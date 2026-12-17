"""查 Python 源码里「引用了却从未定义」的名字（undefined name）。

合并时删掉 ``header_identity`` 赋值却保留引用，``chat_greeting`` 因此抛 ``NameError``。
``py_compile`` 只查语法；这里用标准库 ``symtable`` 补查未绑定的全局引用。
不覆盖全部局部变量、条件赋值或未绑定值错误。

口径：某名字在一个作用域里被「引用」，但它既不是该作用域的局部绑定 / 自由变量，
也不是模块级名字或内置名，即判为未定义。``from x import *`` 的模块无法静态判定，整文件跳过。

用法：python -I scripts/py_undefined_names.py <文件或目录>...   （EXIT 0 = 无问题，1 = 有未定义名）
输出：每行一个问题 ``路径:行号: 作用域: 名字``，末行 ``[py-undefined] 文件 N 个，未定义名 M 处``。
"""
from __future__ import annotations

import ast
import builtins
import pathlib
import symtable
import sys

BUILTINS = set(dir(builtins))
# 导入系统给每个模块注入的隐式全局名，不在 builtins 里
MODULE_MAGIC = {'__file__', '__name__', '__doc__', '__package__', '__spec__', '__loader__', '__builtins__', '__debug__', '__path__', '__cached__'}
SKIP_DIRS = {'tests', 'test', 'site-packages', 'Lib', 'venv', '.venv', 'node_modules', '__pycache__'}


def iter_py_files(args: list[str]) -> list[pathlib.Path]:
    out: list[pathlib.Path] = []
    for raw in args:
        p = pathlib.Path(raw)
        if p.is_dir():
            for f in sorted(p.rglob('*.py')):
                # 测试与第三方包不在检查范围：只守产品自己的服务端代码
                if SKIP_DIRS & set(f.parts):
                    continue
                out.append(f)
        elif p.suffix == '.py':
            out.append(p)
    return out


def has_star_import(tree: ast.AST) -> bool:
    for n in ast.walk(tree):
        if isinstance(n, ast.ImportFrom) and any(alias.name == '*' for alias in n.names):
            return True
    return False


def first_load_line(tree: ast.AST, scope_name: str, name: str) -> int:
    """给出该名字在指定作用域里第一次被「读取」的行号（symtable 只给作用域，不给行号）。"""
    result = 0
    scoped = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)

    def visit(node: ast.AST, current: str) -> None:
        nonlocal result
        if result:
            return
        if isinstance(node, scoped):
            current = getattr(node, 'name', 'lambda')
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id == name and current == scope_name:
            result = getattr(node, 'lineno', 0)
            return
        for child in ast.iter_child_nodes(node):
            visit(child, current)

    visit(tree, '<module>')
    return result


def check_file(path: pathlib.Path) -> list[tuple[int, str, str]]:
    src = path.read_text(encoding='utf-8')
    try:
        tree = ast.parse(src)
    except SyntaxError as exc:
        return [(exc.lineno or 0, '<module>', f'<语法错误 {exc.msg}>')]
    if has_star_import(tree):
        return []
    table = symtable.symtable(src, str(path), 'exec')
    module_names = {
        name for name in table.get_identifiers()
        if table.lookup(name).is_assigned() or table.lookup(name).is_imported() or table.lookup(name).is_namespace()
    }
    problems: list[tuple[int, str, str]] = []

    def walk(scope: symtable.SymbolTable) -> None:
        for name in scope.get_identifiers():
            sym = scope.lookup(name)
            if not sym.is_referenced():
                continue
            bound_here = sym.is_local() or sym.is_parameter() or sym.is_imported() or sym.is_assigned()
            if bound_here or sym.is_free():
                continue
            if name in module_names or name in BUILTINS or name in MODULE_MAGIC:
                continue
            scope_name = '<module>' if scope.get_type() == 'module' else scope.get_name()
            problems.append((first_load_line(tree, scope_name, name), scope.get_name(), name))
        for child in scope.get_children():
            walk(child)

    walk(table)
    return problems


def main(argv: list[str]) -> int:
    targets = argv[1:] or ['.']
    files = iter_py_files(targets)
    total = 0
    for f in files:
        for lineno, scope, name in check_file(f):
            total += 1
            print(f'{f.as_posix()}:{lineno}: {scope}: {name}')
    print(f'[py-undefined] 文件 {len(files)} 个，未定义名 {total} 处')
    return 1 if total else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
