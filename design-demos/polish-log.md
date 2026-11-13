# 打磨记录

每一轮：逐屏看原尺寸截图，写下最伤的三处，改，再截。

## dir1-jetset.html · 第 1 轮 · 2026-11-13

截图：`polish/dir1-jetset/round-1/`

    桌面 1440x900：全页 901px，共 2 屏
      桌面-01.png  图形 0  文字 640 字  底色占 51%
      桌面-02.png  图形 0  文字 0 字  底色占 96%  ← 接近空屏

最伤的三处：
1. 首屏下半近空：PER=10 只摆 10 行，索引页下半是白纸
2. 行距 7px 过密，与 40px 大标题的呼吸不匹配
3. 无 820px 断点，窄口会横向溢出

这一轮改了什么：PER 10→20（一屏收完 20 条真实记忆）；.irow padding 7→10px；补 @media(max-width:820px) 侧栏横排 + 单列。

## dir1-jetset.html · 第 2 轮 · 2026-11-13

复截：`/tmp/pi-dir-shots/1jetset-mem.png`、`1jetset-kb.png`；verify 1440x900 + 375x812 无 JS 错误、console 干净。
首屏满版，20 条索引一屏收住，无空屏。

最伤的三处：
1. Jetset 900 字重大标题是有意的索引反差，落地代码时可降 700-800
2. 移动端侧栏纵排占半屏，方向稿可接受
3. 无（本轮为复截确认，无新伤）

这一轮改了什么：PER 10→20 后复截 mem/kb 两屏；verify 双视口干净、console 零报错。剩余项留到落地时处理。

## dir2-boom.html · 第 1 轮 · 2026-11-13

截图：`polish/dir2-boom/round-1/`

    桌面 1440x900：全页 1017px，共 2 屏
      桌面-01.png  图形 0  文字 496 字  底色占 35%
      桌面-02.png  图形 0  文字 49 字  底色占 78%

最伤的三处：
1. 第二屏近空：colophon 把页面撑出 1017px，第二屏只剩页脚
2. 扉页配置卡与词典行的温度对，但 PER=8 分页偏碎
3. 无 820px 断点

这一轮改了什么：收 colophon 高度让首屏收住；补 @media(max-width:820px) 侧栏横排；活页 PER=8 保留（书页节奏是该方向的骨）。
复截：`/tmp/pi-dir-shots/2boom-mem.png`、`2boom-kb.png`；verify 双视口干净。

## dir4-raycast.html · 第 1 轮 · 2026-11-13

截图：`polish/dir4-raycast/round-1/`

    桌面 1440x900：全页 900px，共 1 屏
      桌面-01.png  图形 0  文字 1418 字  底色占 37%

最伤的三处：
1. 真 bug：#v-memory / #v-kb 内联 display:flex 盖掉 .hide，首屏记忆+知识库两个面板同屏
2. 结果行 padding 10px 偏高，20 条一屏放不下（Raycast 本就滚动，可接受，但首屏被截断的第 8 条观感差）
3. 无 820px 断点

这一轮改了什么：删内联 flex，改 `.hide{display:none!important}` + 类挂 flex；补 820px 断点（侧栏横排）。
复截：`/tmp/pi-dir-shots/4raycast-mem.png`、`4raycast-kb.png` 单面板正常；verify 双视口干净、console 零报错。

## 三方向同屏对比 · 2026-11-13

- 截图：`/tmp/pi-dir-shots/{1jetset,2boom,4raycast}-{mem,kb}.png`
- verify：`design-demos/screenshots/dir*-1440x900.png`、`dir*-375x812.png`
- 三版骨架互不相同：索引即界面（Jetset 白纸黑字超链接蓝）/ 活页档案（Boom 暖纸衬线琥珀）/ 命令栏优先（Raycast ink 单琥珀）
- 数据同组：20 条真实记忆 + 20 条知识库演示（前 7 条来自截图真实条目）
- 交互对齐：tab 切换、搜索过滤、分类/域 chips、行展开/选中、添加、删除二次确认、配置启停用

## plan-card-live.html · 第 1 轮 · 2026-11-13

截图：`polish/plan-card-live/round-1/`

    桌面 1440x900：全页 1212px，共 2 屏
      桌面-01.png  图形 0  文字 494 字  底色占 60%
      桌面-02.png  图形 0  文字 135 字  底色占 67%  ← 连续 2 屏只有文字和框，没有图形也没有大字
    手机 390x844：全页 1236px，共 2 屏
      手机-01.png  图形 0  文字 444 字  底色占 22%
      手机-02.png  图形 0  文字 185 字  底色占 24%  ← 连续 2 屏只有文字和框，没有图形也没有大字

最伤的三处（写到哪一屏、哪个元素）：
1. 检查页副标题 12px，design_lint 红灯「正文字号低于下限」（卡内标签 12px 是允许的下限，页面说明文字不是标签）
2. 桌面第二屏只剩长计划尾 3 行＋折角，是组件检查页自然分屏，不是产品空屏；App 内此前已修 `.plan-card` 改 flex 让折角靠右、收起态藏折角（本轮截图已是修复后产物）
3. PLAN kicker 全大写拉字距被 lint 黄灯提示——这是方向 2 工位仪表的既定骨架（附件截图同款），不是顺手加的模板装饰，保留

这一轮改了什么：检查页 `.sub` 12→14px 过可读性红灯；App 内 `.plan-card` 改 `display:flex;flex-direction:column`、`.in-fold` `align-self:flex-end`、`:not(.open)` 隐藏折角（已完成态收成标题+进度摘要时不再露折角）。

## plan-card-live.html · 第 2 轮 · 2026-11-13

截图：`polish/plan-card-live/round-2/`

    桌面 1440x900：全页 1215px，共 2 屏
      桌面-01.png  图形 0  文字 494 字  底色占 60%
      桌面-02.png  图形 0  文字 157 字  底色占 67%  ← 连续 2 屏只有文字和框，没有图形也没有大字
    手机 390x844：全页 1259px，共 2 屏
      手机-01.png  图形 0  文字 444 字  底色占 25%
      手机-02.png  图形 0  文字 226 字  底色占 26%  ← 连续 2 屏只有文字和框，没有图形也没有大字

最伤的三处（写到哪一屏、哪个元素）：
1. 第二屏「只有文字和框」提示仍触发——组件检查页只有四张卡，没有插画/大字/数据图，属页面性质不是卡缺陷
2. PLAN kicker 全大写与等宽小标签仍是黄灯——方向 2 工位仪表既定骨架（附件截图同款 PLAN kicker + IBM Plex Mono 数字），保留
3. 无新伤：done 收起（无折角、绿色 100%）、doing 脉冲点+amber 40%、pending 全环 0%、long 6/8 折尾，390px 无横溢，折角靠右

这一轮改了什么：仅检查页副标题 12→14px 过 design_lint 红灯；卡样式无再改，收工。
