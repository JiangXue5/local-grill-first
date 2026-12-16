# local-grill-first

`dsh-grill-first` 的 dsh-go 本地适配插件（同时是 Cordis bundle）：

- 在 dsh-go 输入框的 `＋` 菜单和会话标签里提供「需求澄清」原生面板；
- 管理 dsh-grill-first 的全局 / 项目偏好（分页、新增、编辑、启停、删除、批量操作），
  并展示项目背景与任务历史摘要；
- 追加 dsh-go 专用提示：需要提问时用 `ask_user_question`，需求确认用 `grill_confirm`，
  让提问卡和确认卡出现在对话流；
- 把 `grill_confirm` 的提示文案从网页版的「最下面的输入框」改成手机原生卡的「其他回答」。

安装：

```sh
dsh plugin --profile web add /root/.dsh/dsh-go/plugins/local-grill-first
```
