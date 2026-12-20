"""Mistake prevention only. AST checks are not a hostile-code sandbox."""
import ast

ALLOWED_IMPORTS = {'json', 'math', 'datetime', 'statistics', 'numpy', 'pandas', 'scipy', 'collections', 'itertools'}
FORBIDDEN = {'eval', 'exec', 'compile', '__import__', 'open', 'getattr', 'setattr', 'delattr',
    'globals', 'locals', 'vars', 'input', 'breakpoint', 'help', 'exit', 'quit'}
BAD_ATTRIBUTES = {'read_csv', 'read_json', 'read_pickle', 'read_parquet', 'load', 'loadtxt',
    'genfromtxt', 'save', 'savetxt', 'to_csv', 'to_json', 'to_pickle', 'to_parquet',
    'system', 'popen', 'spawn', 'query', 'eval', 'ctypes', 'tofile', 'fromfile', 'memmap'}


class PythonCodeError(ValueError):
    def __init__(self, error):
        super().__init__('PYTHON_CODE_INVALID')
        self.diagnostic = {'line': error.lineno, 'message': error.msg,
            'next_action': 'Execute a module-level script assigning result. Do not use top-level return/break/continue; put reusable logic inside a function.'}


def check_code(code, *, extra_imports=()):
    allowed = ALLOWED_IMPORTS.union(extra_imports)
    try:
        tree = ast.parse(code)
        # ast.parse alone accepts return/break outside a function/loop.
        compile(tree, '<research>', 'exec')
    except SyntaxError as exc:
        raise PythonCodeError(exc) from None
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            if any(n.name.split('.')[0] not in allowed for n in node.names):
                raise ValueError('PYTHON_CODE_POLICY_REJECTED')
        if isinstance(node, ast.ImportFrom) and (node.level or (node.module or '').split('.')[0] not in allowed):
            raise ValueError('PYTHON_CODE_POLICY_REJECTED')
        if isinstance(node, ast.Name) and (node.id in FORBIDDEN or node.id.startswith('__')):
            raise ValueError('PYTHON_CODE_POLICY_REJECTED')
        if isinstance(node, ast.Attribute) and (node.attr.startswith('_') or node.attr in BAD_ATTRIBUTES):
            raise ValueError('PYTHON_CODE_POLICY_REJECTED')
    return tree
