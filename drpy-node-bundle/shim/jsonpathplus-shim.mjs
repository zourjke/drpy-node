// JSONPath（jsonpath-plus）：libs_drpy/htmlParser.js 以 side-effect 导入后裸用
// `JSONPath.JSONPath({path, json})`——bundle 下 UMD 走 CJS 分支丢全局，
// 所有 jsonpath.query（沙箱 pd/pj 的 JSON 规则、JSON 类源）都抛
// "JSONPath is not defined"。树版靠浏览器分支挂 globalThis.JSONPath 工作。
// 挂整个 exports 对象（与浏览器分支同形：{JSONPath: class, ...}）。
// 挂载机制见 ./mount-umd-global.mjs；原件拷贝为 ./original-jsonpathplus.min.js（避免 alias 自环）
import * as lib from './original-jsonpathplus.min.js';
import {mountUmdGlobal} from './mount-umd-global.mjs';

export default mountUmdGlobal('JSONPath', lib);
