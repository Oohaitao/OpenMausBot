"""Create a research-only revision from an immutable closed review."""
from sqlalchemy import text

from database.connection import strategy_write_engine
from services.account_scope import require_owned_account
from services.evidence_hash import digest
from services.native_initialization import saved_submissions
from services.research_configuration import _read,_groups
from services.research_jobs import ACTIVE_INITIALIZATION,DISPATCHER,insert_job,prepare_job,require_research_dispatch_owner
from services.professional_quant import binding


def request_revision(owner,account,review_id):
    require_research_dispatch_owner()
    with strategy_write_engine().begin() as connection:
        require_owned_account(account,owner,connection=connection)
        scope={'owner':owner,'account':account,'review':review_id}
        account_row=connection.execute(text("""
            SELECT id,engine_type,max_leverage FROM accounts
            WHERE id=:account AND user_id=:owner AND is_deleted IS FALSE FOR UPDATE
        """),scope).one()
        if account_row.engine_type!='FACTOR_DRIVEN':
            raise ValueError('FACTOR_DRIVEN_ACCOUNT_REQUIRED')
        review=connection.execute(text("""
            SELECT r.*,v.definition,v.template_id,v.deleted_at,
                   v.definition_hash AS current_hash,e.strategy_hash,e.report
            FROM strategy_review_sessions r
            JOIN adaptive_strategy_versions v ON v.id=r.strategy_version_id AND v.owner_id=r.owner_id
            JOIN adaptive_strategy_validation_runs e ON e.id=r.evaluation_id AND e.strategy_version_id=v.id AND e.owner_id=r.owner_id
            WHERE r.id=:review AND r.owner_id=:owner AND r.account_id=:account FOR UPDATE OF r
        """),scope).mappings().one_or_none()
        if not review or not review['closed_at'] or review['state']!='REVISION_REQUIRED':
            raise ValueError('CLOSED_REVISION_REQUIRED')
        if (review['deleted_at'] or review['current_hash']!=review['definition_hash']
                or digest(review['definition'])!=review['definition_hash']
                or review['strategy_hash']!=review['definition_hash']
                or digest(review['report'])!=review['evaluation_hash']):
            raise ValueError('REVIEW_SOURCE_EVIDENCE_CHANGED')
        key='omb:review-research:'+review_id
        old=connection.execute(text("""
            SELECT id,state FROM adaptive_strategy_research_jobs
            WHERE owner_id=:owner AND account_id=:account AND idempotency_key=:key
        """),{**scope,'key':key}).mappings().one_or_none()
        if old:
            return {'job_id':old['id'],'state':old['state']}
        if connection.execute(text(f"""
            SELECT EXISTS (SELECT 1 FROM adaptive_strategy_research_jobs WHERE account_id=:account AND state IN ('REQUESTED','RUNNING'))
              OR EXISTS (SELECT 1 FROM adaptive_strategy_initializations WHERE account_id=:account AND status IN ({ACTIVE_INITIALIZATION}))
        """),scope).scalar_one():
            raise ValueError('RESEARCH_ALREADY_RUNNING')
        groups=_groups(_read(connection,account))
        if not groups['research'] or not groups['resources']['enabled']:
            raise ValueError('LAB_CONFIGURATION_REQUIRED')
        matches=[item for item in saved_submissions(account,groups['research'],groups['topics'],
                   topic_override=review['definition']['family'],factor_pool=groups['factor_pool'],config=groups['resources'])
                 if review['definition']['symbols']==[item.symbol] and review['definition']['market_sources']==[item.market_source]]
        if len(matches)!=1:
            raise ValueError('REVIEW_RESEARCH_CONFIGURATION_SCOPE_MISMATCH')
        if matches[0].research_mode=='TEMPLATE':
            raise ValueError('REVIEW_RESEARCH_AI_MODE_REQUIRED')
        binding('research')
        request,window,snapshot=prepare_job(connection,owner,account_row,matches[0])
        feedback={'source_review_id':review_id,'source_strategy_version_id':review['strategy_version_id'],
                  'source_template_id':review['template_id'],'source_definition_hash':review['definition_hash'],
                  'source_evaluation_id':review['evaluation_id'],'source_evaluation_hash':review['evaluation_hash'],
                  'source_definition':review['definition'],'decision':review['decision'],'discussion':review['turns'],
                  'source_evaluation_summary':{'train_gate':review['report'].get('train_gate'),
                     'evidence_kind':review['report'].get('evidence_kind'),
                     'metrics':{key:segment.get('metrics') for key,segment in review['report'].get('segments',{}).items()}},
                  'instruction':'Reproduce the original rules using the new frozen scope, address the review objections, and propose only evidence-supported revisions.'}
        result={'dispatcher':DISPATCHER,'operation':'CANDIDATE_RESEARCH','phase':'QUEUED',
                'trigger':'APPROVAL_RESEARCH','review_revision_of':review_id,'parent_version_id':review['strategy_version_id'],
                'window_resolution':window,'configuration_snapshot':snapshot,'review_feedback':feedback,
                'review_feedback_hash':digest(feedback),'review_research':{'state':'QUEUED','auto_submit':True,'review_ids':[]}}
        job=insert_job(connection,owner,account,'RESEARCH',request.model_dump(),result,key)
        return {'job_id':job,'state':'REQUESTED'}
