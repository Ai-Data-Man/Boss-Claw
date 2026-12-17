// Python 未定义名守卫（undefined name）：守合并 / 重构后「引用了却从未定义」的变量。
//
// 合并时删掉 header_identity 赋值却保留引用，chat_greeting 因此抛 NameError。
// py_compile 只查语法；本守卫补查未绑定的全局引用，不覆盖所有局部变量或条件赋值错误。
//
// 做法：先给检查器喂一段「确定有未定义名」的样本，证明检查器本身在工作（防止静默放行），
// 再扫 camoufox/ 下全部产品侧 Python。找不到 Python 时明确提示跳过（本机 / CI 均有 Python）。
//
// 用法：node scripts/py-undefined-names-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const checker = join(root, 'scripts', 'py_undefined_names.py');

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) pass += 1;
  else failures.push(name + (detail ? `\n      ${detail}` : ''));
}

function findPython() {
  const candidates = [];
  if (process.env.BOSSCLAW_PYTHON) candidates.push(process.env.BOSSCLAW_PYTHON);
  try {
    const state = JSON.parse(readFileSync(join(homedir(), '.bossclaw', 'engine-state.json'), 'utf8'));
    if (state?.python) candidates.push(state.python);
  } catch { /* 没装引擎 venv 时走系统 Python */ }
  candidates.push(process.platform === 'win32' ? 'py' : 'python3', 'python');
  for (const cand of candidates) {
    if (cand.includes('/') || cand.includes('\\')) {
      if (existsSync(cand)) return cand;
      continue;
    }
    const probe = spawnSync(cand, ['-I', '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8', windowsHide: true });
    if (probe.status === 0) return cand;
  }
  return null;
}

const py = findPython();
if (!py) {
  console.log('[py-undefined] 跳过：本机未找到 Python（设 BOSSCLAW_PYTHON 可指定）');
  process.exit(0);
}
const run = (args, cwd) =>
  spawnSync(py, ['-I', checker, ...args], { encoding: 'utf8', cwd, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });

// 1) 检查器自检：带未定义名的样本必须被报出来（否则守卫形同虚设）
const temp = mkdtempSync(join(tmpdir(), 'bossclaw-pycheck-'));
try {
  writeFileSync(join(temp, 'sample.py'), 'def f(page):\n    return header_identity.get("recruiter")\n');
  const self = run([temp], root);
  check('检查器能运行', self.status !== null && !/Traceback/.test(self.stderr || ''), String(self.stderr || '').slice(0, 300));
  check('带未定义名的样本被报出（header_identity）', /sample\.py:\d+: f: header_identity/.test(self.stdout || ''), String(self.stdout || '').slice(0, 300));
  check('有未定义名时退出码为 1', self.status === 1, String(self.status));
  writeFileSync(join(temp, 'sample.py'), 'print(missing)\ndef f():\n    return missing\n');
  const moduleRef = run([temp], root);
  check('模块级引用不是定义，模块和函数内缺失名均被报告', moduleRef.status === 1
    && /sample\.py:1: top: missing/.test(moduleRef.stdout || '')
    && /sample\.py:3: f: missing/.test(moduleRef.stdout || ''), String(moduleRef.stdout || ''));
  writeFileSync(join(temp, 'sample.py'), 'def f(page):\n    header_identity = dict(page)\n    return header_identity.get("recruiter")\n');
  const clean = run([temp], root);
  check('已定义的名字不误报', clean.status === 0 && /未定义名 0 处/.test(clean.stdout || ''), String(clean.stdout || '').slice(0, 300));
} finally {
  rmSync(temp, { recursive: true, force: true });
}

// 2) 产品侧 Python：零未定义名
const real = run([join(root, 'camoufox')], root);
check('camoufox_server.py 所在目录扫描无崩溃', real.status !== null && !/Traceback/.test(real.stderr || ''), String(real.stderr || '').slice(0, 400));
const reported = (real.stdout || '').split('\n').filter((l) => /\.py:\d+: /.test(l));
check('camoufox/ 下没有未定义名', real.status === 0 && reported.length === 0, reported.slice(0, 20).join('\n'));
check('扫描覆盖到 camoufox_server.py 之外的文件（文件数 ≥ 10）', /文件 (\d+) 个/.test(real.stdout || '') && Number(/文件 (\d+) 个/.exec(real.stdout)[1]) >= 10, String(real.stdout || '').split('\n').slice(-1)[0]);

if (failures.length) {
  console.error(`\n[py-undefined 回归] 通过 ${pass} 项，失败 ${failures.length} 项\n`);
  for (const f of failures) console.error(`  ✗ ${f}\n`);
  process.exit(1);
}
console.log(`[py-undefined 回归] 全部通过：${pass} 项（${/文件 \d+ 个，未定义名 \d+ 处/.exec(real.stdout || '')?.[0] || ''}）`);
