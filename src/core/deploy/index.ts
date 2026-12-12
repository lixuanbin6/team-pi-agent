// index.ts — deploy 域出口（G-1）。内置适配器靠副作用 import 自注册；
// 新增发布后端 = 新写 xxx.ts（模块末尾自注册）+ 这里加一行 import，编排层与看板零改动。
import "./jenkins";
export * from "./adapter";
export * from "./config";
export * from "./flow";
