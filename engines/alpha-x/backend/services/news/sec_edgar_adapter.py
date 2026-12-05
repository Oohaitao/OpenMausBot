"""Point-in-time SEC EDGAR filings and XBRL disclosures."""
import re
from datetime import date, datetime, timedelta, timezone
from threading import Lock
from time import sleep

import requests
from sqlalchemy import text

from services.evidence_hash import canonical_json, digest


FORMS = frozenset({'10-K', '10-Q', '8-K', '20-F', '40-F', '6-K'})
COLUMNS = ('accessionNumber', 'acceptanceDateTime', 'form', 'primaryDocument', 'reportDate', 'items')
ACCESSION = re.compile(r'[0-9]{10}-[0-9]{2}-[0-9]{6}')
DOCUMENT = re.compile(r'[A-Za-z0-9_-][A-Za-z0-9_.-]*')
ARCHIVE = re.compile(r'CIK[0-9]{10}-submissions-[0-9]+[.]json')
SEC_DATA_URL = 'https://data.sec.gov'
_request_lock = Lock()


class SecEvidenceUnavailable(ValueError):
    pass


def filing_observations(columns, *, cik, start, end):
    if 'acceptanceDateTime' not in columns:
        return
    for accession, accepted, form, document, report_date, items in zip(*(columns[name] for name in COLUMNS), strict=True):
        if form.removesuffix('/A') not in FORMS or not accepted:
            continue
        published = datetime.fromisoformat(accepted.replace('Z', '+00:00'))
        if published.tzinfo is None or not start <= int(published.timestamp()) < end:
            continue
        if not ACCESSION.fullmatch(accession) or not DOCUMENT.fullmatch(document):
            continue
        yield {
            'accession': accession, 'cik': cik, 'form': form, 'published_at': int(published.timestamp()),
            'period_end': report_date or None,
            'items': [item.strip() for item in (items or '').split(',') if item.strip()],
            'source_url': f'https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession.replace("-", "")}/{document}',
        }


def fundamental_observations(company_facts, filings):
    by_accession = {filing['accession']: filing for filing in filings}
    for taxonomy, concepts in company_facts['facts'].items():
        for concept, definition in concepts.items():
            for unit, values in definition['units'].items():
                for value in values:
                    filing = by_accession.get(value.get('accn'))
                    if filing is None:
                        continue
                    yield {
                        'accession': filing['accession'], 'cik': filing['cik'],
                        'taxonomy': taxonomy, 'concept': concept, 'unit': unit,
                        'period_start': value.get('start'), 'period_end': value['end'],
                        'value': value['val'], 'published_at': filing['published_at'],
                        'source_url': filing['source_url'],
                    }


def issuer_classification_observation(metadata, cik):
    reported_cik = str(metadata.get('cik', ''))
    if not re.fullmatch(r'[0-9]{1,10}', reported_cik) or reported_cik.zfill(10) != cik:
        raise SecEvidenceUnavailable('SEC_SUBMISSION_CIK_MISMATCH')
    if 'sic' not in metadata:
        return None
    raw_code = metadata['sic']
    code = str(raw_code) if raw_code is not None else ''
    if code and not re.fullmatch(r'[0-9]{4}', code):
        return None
    description = metadata.get('sicDescription')
    return {'system': 'SEC_SIC', 'code': code or None, 'cik': cik, 'source': 'SEC_EDGAR',
            'description': description if code and isinstance(description, str) and description else None,
            'source_url': f'{SEC_DATA_URL}/submissions/CIK{cik}.json'}


def fetch_evidence(cik, start, end, *, user_agent):
    if not re.fullmatch(r'[0-9]{1,10}', cik) or int(cik) == 0:
        raise SecEvidenceUnavailable('SEC_CIK_INVALID')
    if not user_agent or '@' not in user_agent:
        raise SecEvidenceUnavailable('SEC_USER_AGENT_REQUIRED')
    cik = cik.zfill(10)
    # Archive coverage uses filing dates, which can differ from UTC acceptance dates.
    start_date = datetime.fromtimestamp(start, timezone.utc).date() - timedelta(days=1)
    end_date = datetime.fromtimestamp(end, timezone.utc).date() + timedelta(days=1)
    with requests.Session() as session:
        session.headers.update({'User-Agent': user_agent, 'Accept': 'application/json'})

        def get(path):
            # SEC limits requests per second across the client's concurrent requests.
            with _request_lock:
                try:
                    response = session.get(SEC_DATA_URL + path, timeout=(5, 15), allow_redirects=False)
                except requests.RequestException as error:
                    raise SecEvidenceUnavailable('SEC_REQUEST_FAILED') from error
                finally:
                    sleep(0.15)
            if response.status_code != 200:
                raise SecEvidenceUnavailable(f'SEC_HTTP_{response.status_code}')
            return response.json()

        metadata = get(f'/submissions/CIK{cik}.json')
        classification = issuer_classification_observation(metadata, cik)
        submission = metadata['filings']
        filings = list(filing_observations(submission['recent'], cik=cik, start=start, end=end))
        for archive in submission['files']:
            if date.fromisoformat(archive['filingTo']) < start_date or date.fromisoformat(archive['filingFrom']) > end_date:
                continue
            if not ARCHIVE.fullmatch(archive['name']):
                raise SecEvidenceUnavailable('SEC_SUBMISSION_ARCHIVE_INVALID')
            filings.extend(filing_observations(get('/submissions/' + archive['name']), cik=cik, start=start, end=end))
        filings = sorted({row['accession']: row for row in filings}.values(), key=lambda row: (row['published_at'], row['accession']))
        data = get(f'/api/xbrl/companyfacts/CIK{cik}.json') if filings else None
    return {'filings': filings, 'fundamentals': list(fundamental_observations(data, filings)) if data else [],
            'issuer_classification': classification}


def save_evidence(connection, underlying_id, evidence):
    records = [
        {
            'underlying_id': underlying_id, 'kind': kind, 'key': digest(observation),
            'accession': observation['accession'], 'published_at': observation['published_at'],
            'payload': canonical_json(observation),
        }
        for kind, observations in (('filing', evidence['filings']), ('fundamental', evidence['fundamentals']))
        for observation in observations
    ]
    if records:
        connection.execute(text("""
            INSERT INTO quant_equity_sec_evidence
                (underlying_id, kind, evidence_key, accession, published_at, payload)
            VALUES (:underlying_id, :kind, :key, :accession, :published_at, CAST(:payload AS jsonb))
            ON CONFLICT (underlying_id, evidence_key) DO NOTHING
        """), records)
    classification = evidence.get('issuer_classification')
    if classification is not None:
        connection.execute(text('SELECT pg_advisory_xact_lock(hashtextextended(:scope, 0))'),
                           {'scope': f'quant-sec-issuer-classification:{underlying_id}'})
        connection.execute(text("""
            INSERT INTO quant_equity_issuer_classifications
                (underlying_id, system, code, description, cik, source, source_url)
            SELECT :underlying_id, :system, :code, :description, :cik, :source, :source_url
            WHERE NOT EXISTS (
                SELECT 1 FROM (
                    SELECT code, description, cik
                    FROM quant_equity_issuer_classifications
                    WHERE underlying_id = :underlying_id AND system = :system
                    ORDER BY received_at DESC, observation_id DESC
                    LIMIT 1
                ) current
                WHERE current.code IS NOT DISTINCT FROM :code
                  AND current.description IS NOT DISTINCT FROM :description
                  AND current.cik = :cik
            )
        """), {'underlying_id': underlying_id, **classification})


def read_issuer_classifications(connection, underlying_ids, as_of):
    if not underlying_ids:
        return {}
    rows = connection.execute(text("""
        SELECT current.*, received_at AS available_at
        FROM (
            SELECT DISTINCT ON (underlying_id) underlying_id, observation_id, system, code,
                   description, cik, source, source_url, received_at
            FROM quant_equity_issuer_classifications
            WHERE underlying_id = ANY(:underlying_ids) AND system = 'SEC_SIC' AND received_at <= :as_of
            ORDER BY underlying_id, received_at DESC, observation_id DESC
        ) current
        WHERE code IS NOT NULL
    """), {'underlying_ids': list(underlying_ids), 'as_of': as_of}).mappings().all()
    return {row['underlying_id']: dict(row) for row in rows}


def read_evidence(connection, underlying_id, start, end, as_of, *, kind=None, limit=100, offset=0):
    params = {'underlying_id': underlying_id, 'start': start, 'end': end, 'as_of': as_of,
              'kind': kind, 'limit': limit + 1, 'offset': offset}
    rows = connection.execute(text("""
        SELECT kind, evidence_key, payload, received_at, GREATEST(published_at, received_at) AS available_at
        FROM quant_equity_sec_evidence
        WHERE underlying_id = :underlying_id AND published_at >= :start AND published_at < :end
          AND published_at <= :as_of AND received_at <= :as_of
          AND (CAST(:kind AS text) IS NULL OR kind = :kind)
        ORDER BY published_at DESC, evidence_key
        LIMIT :limit OFFSET :offset
    """), params).mappings().all()
    return [
        {**row['payload'], 'kind': row['kind'], 'evidence_key': row['evidence_key'],
         'received_at': row['received_at'], 'available_at': row['available_at']}
        for row in rows[:limit]
    ], len(rows) > limit
