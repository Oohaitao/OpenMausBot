"""Produce only the requested development prefixes for local request reconstruction."""
import json
import sys
from frame import frame
from guard import require
from replay import replay_guard


if __name__ == "__main__":
    requests=json.load(sys.stdin)
    require(type(requests) is list and 0<len(requests)<=160,"INVALID_REGRESSION_BATCH")
    with replay_guard(learning=sys.argv[1:]==["--learning"]) as policy:
        result=[frame(policy,**r) for r in requests]
    print(json.dumps(result,allow_nan=False,separators=(",",":")))
