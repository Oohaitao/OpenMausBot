"""Read bounded exchange history windows without treating a full page as coverage."""


def read_windows(fetch,begin,end,*,limit,window_ms=6*86400*1000):
    """Inclusive millisecond windows, bisect saturated pages.

    A saturated single millisecond cannot be resolved by a time cursor.
    Return None instead of asserting complete coverage.
    """
    if begin<0 or end<begin:
        raise ValueError('LIVE_RECEIPT_WINDOW_INVALID')
    pending=[]
    cursor=begin
    while cursor<=end:
        right=min(end,cursor+window_ms-1)
        pending.append((cursor,right))
        cursor=right+1
    output=[]
    while pending:
        left,right=pending.pop()
        page=fetch(left,right)
        if not isinstance(page,list):
            return None
        if len(page)<limit:
            if any(not left<=int(row['time'])<=right for row in page):
                return None
            output.extend(page)
        elif left==right:
            return None
        else:
            middle=(left+right)//2
            pending.extend(((middle+1,right),(left,middle)))
    return sorted(output,key=lambda row:int(row['time']))
