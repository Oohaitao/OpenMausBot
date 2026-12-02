"""Lossless per-group model records; no business-field renaming or pruning."""
from copy import deepcopy

# These are executable tool/output examples, not observed business-record groups.
CONTRACT_KEYS = frozenset({'tools', 'dsl_example', 'dsl_schema', 'definition', 'output_schema', 'json_schema'})


def encode_record_groups(value, group=None):
    if isinstance(value, list):
        converted = [encode_record_groups(item) for item in value]
        if len(value) > 1 and all(isinstance(item, dict) and item for item in value):
            columns = list(dict.fromkeys(key for item in value for key in item))
            # These named business groups share a schema with optional fields.
            same_group = (group in {'statistics', 'unavailable', 'redundancy'} and all(
                'factor' in item and 'period' in item for item in value)) or (
                group == 'combination_matrix' and all(
                    'combination_id' in item and 'direction_id' in item for item in value))
            if same_group or all(set(item) == set(columns) for item in value):
                return {'columns': columns, 'data': [[item.get(key) for key in columns] for item in converted]}
        if group == 'selected' and len(value) > 1 and all(isinstance(item, (list, tuple)) and len(item) == 2
                and all(isinstance(field, str) for field in item) for item in value):
            return {'columns': ['factor', 'period'], 'data': deepcopy(value)}
        return converted
    if isinstance(value, dict):
        # Already columnar data is not traversed as a new group or re-encoded.
        if isinstance(value.get('columns'), list) and isinstance(value.get('data'), list):
            columns = value['columns']
            if len(set(columns)) != len(columns) or any(not isinstance(row, list) or len(row) != len(columns)
                    for row in value['data']):
                raise ValueError('invalid_record_group')
            return deepcopy(value)
        return {key: deepcopy(item) if key in CONTRACT_KEYS else encode_record_groups(item, key)
            for key, item in value.items()}
    return value


RECORD_INPUT_CONTRACT = (
    '\nData groups use their own {columns,data}: each data row maps positionally to that group\'s full field names. '
    'null means missing, never zero. Groups and timeframes remain separate. Ordinary objects stay objects. '
    'Read all supplied fields; do not treat column names as observations. Tool/output contracts and DSL examples '
    'are unchanged. When an output requires object records (including evaluation_claims), reconstruct those '
    'objects from the corresponding columns and rows, preserving exact values and null positions.'
)
