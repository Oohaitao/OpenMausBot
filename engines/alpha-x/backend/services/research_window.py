"""UTC date intent resolved against the latest closed source data."""
import time
from datetime import datetime, timezone
from services.research_request import ResearchRequest

class ResearchSubmission(ResearchRequest):
    start: int | None = None
    end: int | None = None
    start_date: str | None = None
    end_date: str | None = None

    def window(self):
        if self.max_candidates is not None and self.max_trials is not None and self.max_candidates>self.max_trials:raise ValueError('candidate_budget_exceeds_trial_budget')
        if self.window_mode == 'LAST_N_DAYS':
            if self.recent_days is None:raise ValueError('RESEARCH_RECENT_DAYS_REQUIRED')
            if self.start_date or self.end_date:raise ValueError('RELATIVE_WINDOW_CANNOT_INCLUDE_FIXED_DATES')
            return self
        if self.window_mode == 'LAST_N_HOURS':
            if self.recent_hours is None:raise ValueError('RESEARCH_RECENT_HOURS_REQUIRED')
            if self.start_date or self.end_date:raise ValueError('RELATIVE_WINDOW_CANNOT_INCLUDE_FIXED_DATES')
            return self
        if self.window_mode == 'EXPLICIT' and (self.recent_days is not None or self.recent_hours is not None):
            raise ValueError('FIXED_WINDOW_CANNOT_INCLUDE_RELATIVE_SIZE')
        if self.start_date is not None:
            if self.start_date: datetime.strptime(self.start_date,'%Y-%m-%d')
            if self.end_date:datetime.strptime(self.end_date,'%Y-%m-%d')
            if self.end_date and not self.start_date:raise ValueError('RESEARCH_START_REQUIRED_WITH_FIXED_END')
            return self
        if self.start is None or self.end is None:raise ValueError('RESEARCH_START_REQUIRED')
        return super().window()

def utc_day(value):
    return int(datetime.strptime(value,'%Y-%m-%d').replace(tzinfo=timezone.utc).timestamp())

def resolve(values, repository=None, current=None):
    from services.canonical_market.repository import MarketDataRepository
    current=int(current if current is not None else time.time())
    repo=repository or MarketDataRepository(source=values.market_source)
    latest=repo.latest_closed_end(values.symbol,current)
    if latest is None:raise ValueError('RESEARCH_CLOSED_HISTORY_UNAVAILABLE')
    start=utc_day(values.start_date) if values.start_date else values.start
    relative = values.window_mode in {'LAST_24_HOURS', 'LAST_N_DAYS', 'LAST_N_HOURS'}
    desired=latest if relative else utc_day(values.end_date)+86400 if values.end_date else latest if values.start_date is not None else values.end
    if not relative and values.end_date and utc_day(values.end_date)>current:raise ValueError('RESEARCH_FUTURE_DATE')
    end=min(desired,latest,current//60*60)
    if values.window_mode == 'LAST_N_DAYS':start=end-values.recent_days*86400
    elif values.window_mode == 'LAST_N_HOURS':start=end-values.recent_hours*3600
    elif values.window_mode=='LAST_24_HOURS' or (values.start_date=='' and not values.end_date):start=end-86400
    if start is None or start <= 0:
        raise ValueError('RESEARCH_START_REQUIRED')
    if end<=start:raise ValueError('RESEARCH_DATA_BEFORE_START')
    if end-start>180*86400:raise ValueError('RESEARCH_WINDOW_BUDGET_EXCEEDED_180_DAYS')
    gaps=repo.missing_ranges(values.symbol,start,end)
    request=ResearchRequest.model_validate({**values.model_dump(exclude={'start_date','end_date'}),'start':start,'end':end})
    return request,{'start':start,'end_exclusive':end,'latest_closed_end':latest,
        'window_mode':values.window_mode,'recent_days':values.recent_days,'recent_hours':values.recent_hours,
        'end_mode':'LAST_N_DAYS' if values.window_mode=='LAST_N_DAYS' else 'LAST_N_HOURS' if values.window_mode=='LAST_N_HOURS' else 'LAST_24_HOURS' if values.window_mode=='LAST_24_HOURS' or values.start_date=='' else 'FIXED_DATE' if values.end_date else 'LATEST_CLOSED' if values.start_date else 'LEGACY_INTEGER',
        'missing_ranges':gaps,'coverage_complete':not gaps,'resolved_at':current,'market_source':values.market_source,'symbol':values.symbol, 'resolved_start':start,'resolved_end_exclusive':end,'last_closed_bar_at':latest-60,'data_lag_seconds':max(0,current//60*60-latest)}
