// 沙箱全局自检（bundle 上下文回归门）
//
// 背景：spider 沙箱的全局表里有多个 UMD 全局挂载型模块（CryptoJS/JSEncrypt/
// pako/JSON5/jinja/NODERSA/gbkTool/randomUa/jsonpath/JSONPath）。树版靠 UMD 的
// 浏览器分支挂 globalThis；rolldown 打包后会走 CJS 分支，全局丢失 → 源里裸
// 引用即 ReferenceError（典型：/api/设置中心 报 CryptoJS is not defined、
// JSON 类源报 JSONPath is not defined）。
//
// 这个入口由 rolldown 以与 server.bundle 相同的配置打成 sandbox-check.bundle.mjs，
// 放在 staging（干净目录、只有微型 node_modules）里运行，两层校验：
//   ① 存在性：两张全局表逐键 typeof 非 undefined
//   ② 调用性：关键库真实调用一次——只测存在会漏「闭包内裸引用全局」的埋雷
//      （jsonpath 事故：jsonpath 对象存在但 .query() 内部裸用 JSONPath 才炸）
// 任一失败即 exit 1，作为出包前的硬门。
//
// 用法（打包脚本自动执行）：
//   node sandbox-check.bundle.mjs
import vm from 'vm';
import {STATIC_LIBS_SANDBOX, STATIC_DRPY_CUSTOM_SANDBOX, GLOBAL_STATIC_SANDBOX, getSandbox} from '../libs/drpyS.js';

const tables = {
    STATIC_LIBS_SANDBOX,
    STATIC_DRPY_CUSTOM_SANDBOX,
};

// 沙箱两表之外、主服务图内裸引用的 UMD 全局（side-effect 导入型库）。
// 沙箱表盖不到它们——v2.0.7 bundle 首页 500 "marked is not defined" 即此盲区。
// 注意：必须同时在此 side-effect import 消费文件（check 入口走 drpyS，图里
// 天然不含 controllers；不 import 则模块不进 check bundle，校验假阴性）。
// 新增主服务 UMD 库时：下面加 import + 名单登记（审计法：grep "^import\s*['\"]"）
import '../utils/marked.min.js';

const SERVICE_UMD_GLOBALS = ['marked'];

const problems = [];
let total = 0;
for (const [tableName, table] of Object.entries(tables)) {
    for (const [key, value] of Object.entries(table)) {
        total++;
        if (value === undefined || value === null) {
            problems.push(`${tableName}.${key}`);
        }
    }
}
for (const name of SERVICE_UMD_GLOBALS) {
    total++;
    if (typeof globalThis[name] === 'undefined') {
        problems.push(`SERVICE_UMD_GLOBALS.${name}`);
    }
}

// 调用级冒烟：覆盖「对象存在、内部裸引用全局，调用才炸」的库。
// 断言尽量用最小值语义，任何 throw 或结果不符即出包失败。
// 注意各库参数顺序：htmlParser.jsonpath.query(jsonObject, path)（json 在前）
const jsonpath = STATIC_LIBS_SANDBOX.jsonpath;
const SMOKE_CHECKS = [
    ['jsonpath.query', () => {
        const r = jsonpath.query({a: 1}, '$.a');
        return Array.isArray(r) && r.length === 1 && r[0] === 1;
    }],
    ['CryptoJS.MD5', () => /^[0-9a-f]{32}$/.test(STATIC_LIBS_SANDBOX.CryptoJS.MD5('drpy').toString())],
    ['pako.gzip/ungzip', () => {
        const gz = STATIC_LIBS_SANDBOX.pako.gzip('drpy');
        const back = STATIC_LIBS_SANDBOX.pako.ungzip(gz, {to: 'string'});
        return back === 'drpy';
    }],
    ['JSON5.parse', () => {
        const v = STATIC_LIBS_SANDBOX.JSON5.parse('{a:1}');
        return v && v.a === 1;
    }],
    ['jinja.render', () => {
        const out = STATIC_LIBS_SANDBOX.jinja.render('{{a}}', {a: 'ok'});
        return String(out).includes('ok');
    }],
    ['gbkTool.encode/decode', () => {
        const enc = STATIC_LIBS_SANDBOX.gbkTool.encode('中文');
        return typeof enc === 'string' && STATIC_LIBS_SANDBOX.gbkTool.decode(enc) === '中文';
    }],
    ['JSEncrypt new', () => {
        // 只验证构造路径无裸引用，不校验密钥
        const rsa = new STATIC_LIBS_SANDBOX.JSEncrypt();
        return typeof rsa === 'object';
    }],
    ['randomUa.generateUa', () => typeof STATIC_LIBS_SANDBOX.randomUa.generateUa() === 'string'],
    ['marked.parse', () => String(globalThis.marked.parse('# t')).includes('<h1')],
];
for (const [name, fn] of SMOKE_CHECKS) {
    total++;
    try {
        if (!fn()) problems.push(`SMOKE.${name}（返回不符预期）`);
    } catch (e) {
        problems.push(`SMOKE.${name}（抛错: ${e.message}）`);
    }
}

// 服务端模块图内显式挂载的 globalThis 名单（drpyInject/es6-extend/drpyS/
// drpyCustom/utils-file 的 `globalThis.X =` 赋值）——bundle 内联后同样执行，
// 但 rolldown 的模块包装可能改变执行顺序/条件，这里逐个 typeof 兜底。
// 生成/更新：grep -rhoE "globalThis\.[A-Za-z_$]+[A-Za-z0-9_$]*\s*=" libs/ libs_drpy/ utils/ \
//   | sed -E 's/globalThis\.//;s/\s*=$//' | sort -u
// 排除项：HOST/oheaders/rule_fetch_params/_checkTemplateFunc（沙箱 init 脚本内挂，
// 非服务端）、import（海阔条件分支）、jsp/pd/pdfa/pdfh（服务端已由 drpyInject 挂，
// 沙箱 init 会覆盖实例，服务端值在）
const SERVER_GLOBAL_MOUNTED = [
    'BaseSpider', 'JSFile', 'JSProxyStream', 'aesX', 'axios', 'axiosX', 'batchFetch',
    'cheerio', 'cookieToJson', 'desX', 'hlsParser', 'iconv', 'js2Proxy', 'jsonToCookie',
    'jsonpath', 'jsoup', 'jsp', 'keysToLowerCase', 'local', 'log', 'md5X', 'pd', 'pdfa',
    'pdfh', 'pdfl', 'pj', 'pjfa', 'pjfh', 'pq', 'print', 'qs', 'req', 'responseBase64',
    'rsaX', 'cut', 'matchesAll', 'CryptoJSW', 'DataBase', 'JSONbig', 'JsonBig', '_ENV',
    '_fetch', 'database', 'pupWebview', 'require', 'simplecc', 'base64Decode',
    'base64Encode', 'gzip', 'lrcToSrt', 'parseQueryString', 'strExtract', 'ungzip',
    'executeParse', 'pathLib',
];
for (const name of SERVER_GLOBAL_MOUNTED) {
    total++;
    if (typeof globalThis[name] === 'undefined') {
        problems.push(`server-global.${name}（模块图内未挂载）`);
    }
}

// ==================== 沙箱 context 级（用户真实消费面） ====================
// 前两层校验的是「模块图里挂没挂」；spider 源实际运行在 vm context 里。
// 这里真实创建沙箱，在 context 内逐项 typeof + 调用冒烟——覆盖
// 「注入对象存在、但函数闭包内裸引用全局」的雷（jsonpath 事故形态）。

// 沙箱内执行：返回 [[name, ok, detail], ...]
const SANDBOX_PROBE = `(() => {
  const out = [];
  const check = (name, fn) => {
    try {
      const r = fn();
      out.push([name, r !== false && r !== undefined && r !== null, String(r).slice(0, 60)]);
    } catch (e) { out.push([name, false, 'ERR:' + e.message]); }
  };
  check('jsonpath.query', () => JSON.stringify(jsonpath.query({a:1}, '$.a')));
  check('pj', () => pj('{"a":1}', 'a'));
  check('pjfa', () => JSON.stringify(pjfa({list:[{a:1}]}, 'list')));
  check('pdfh', () => pdfh('<div id="t">x</div>', '#t'));
  check('pdfa', () => pdfa('<div class="c">a</div>', '.c').length);
  check('jsp', () => typeof jsp);
  check('JSON5.parse', () => JSON5.parse('{a:1}').a);
  check('CryptoJS.MD5', () => CryptoJS.MD5('drpy').toString().length);
  check('pako.gzip/ungzip', () => pako.ungzip(pako.gzip('drpy'), {to:'string'}));
  check('jinja.render', () => jinja.render('{{a}}', {a:'ok'}));
  check('gbkTool', () => gbkTool.decode(gbkTool.encode('中文')));
  check('base64', () => base64Decode(base64Encode('中文')));
  check('md5', () => md5('x').length);
  check('randomUa.generateUa', () => randomUa.generateUa());
  check('axios', () => typeof axios);
  check('axiosX', () => typeof axiosX);
  check('cheerio.load', () => cheerio.load('<div>x</div>')('div').text());
  check('qs.parse', () => qs.parse('a=1').a);
  check('hlsParser', () => typeof hlsParser);
  check('template', () => typeof template);
  check('batchExecute', () => typeof batchExecute);
  check('pathLib.basename', () => pathLib.basename('/x/y.txt'));
  check('COOKIE', () => typeof COOKIE.get);
  check('ENV.get', () => typeof ENV.get);
  check('urljoin', () => urljoin('http://a.com', '/b'));
  check('setResult', () => setResult([{title:'t', url:'u'}])[0].vod_name);
  check('jsoup', () => typeof jsoup);
  check('Quark/Baidu/UC', () => typeof Quark + typeof Baidu + typeof UC);
  check('createWebDAVClient', () => typeof createWebDAVClient);
  check('createFTPClient', () => typeof createFTPClient);
  check('require(xmlhttprequest)', () => typeof require('xmlhttprequest').XMLHttpRequest);
  check('require(https-proxy-agent)', () => typeof require('https-proxy-agent').HttpsProxyAgent);
  check('WebAssembly', () => typeof WebAssembly);
  check('TextDecoder', () => new TextDecoder().decode(new Uint8Array([65])));
  return out;
})()`;

const {context: sandboxCtx} = await getSandbox({});

// 3a) 沙箱内全部注入名的 typeof（三表合并全量覆盖；undefined 即失败）
const probeNames = Object.keys(GLOBAL_STATIC_SANDBOX);
const typeofExpr = '[' + probeNames.map((n) => `[${JSON.stringify(n)}, typeof ${n}]`).join(',') + ']';
for (const [name, t] of vm.runInContext(typeofExpr, sandboxCtx)) {
    total++;
    if (t === 'undefined') problems.push(`sandbox.${name}（context 内 undefined）`);
}

// 3b) 沙箱内调用冒烟
for (const [name, ok, detail] of vm.runInContext(SANDBOX_PROBE, sandboxCtx)) {
    total++;
    if (!ok) problems.push(`SANDBOX.${name}（${detail}）`);
}

if (problems.length > 0) {
    console.error(`[sandbox-check] FAILED: ${problems.length}/${total} 项校验失败`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
}

console.log(`[sandbox-check] OK: ${total} 项（全局存在性 + 关键库调用冒烟）全部可用`);
// drpyS 顶层可能留下句柄（日志/数据库），显式退出
process.exit(0);
