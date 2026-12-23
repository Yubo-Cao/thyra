// Simplified Chinese messages for the settings group; keys are the English source.
export default {
  "Inferred under the remote home directory": "自动推断远程主目录下的路径",
  Auto: "自动",

  // Configuration dialog
  Appearance: "外观",
  Behavior: "行为",
  Connection: "连接",
  Integrations: "集成",
  "Current connection": "当前连接",
  "Saving...": "正在保存…",
  Unsupported: "不支持",
  "Blocked by browser permissions": "已被浏览器权限阻止",
  "On · Background push": "开启 · 后台推送",
  "On · Active page only": "开启 · 仅限当前页面",
  Off: "关闭",
  Configuration: "设置",
  "Dismiss Configuration": "关闭设置",
  "Appearance, behavior, connections, and agent integrations":
    "外观、行为、连接和 Agent 集成",
  "Close Configuration": "关闭设置",
  "Configuration categories": "设置分类",
  "Saved in this browser.": "保存在此浏览器中。",
  Theme: "主题",
  "Application appearance": "应用外观",
  "Use light theme": "使用浅色主题",
  "Use dark theme": "使用深色主题",
  "Use system theme": "跟随系统主题",
  "Accent color": "强调色",
  "Text size": "文字大小",
  "Scale the interface": "缩放界面",
  "Decrease text size": "减小文字大小",
  "Reset text size, currently {scale}%": "重置文字大小，当前为 {scale}%",
  "Increase text size": "增大文字大小",
  "Terminal font": "终端字体",
  "Downloaded when first chosen": "首次选用时下载",
  Language: "语言",
  "Reloads the page to apply.": "将重新加载页面以应用。",
  "Terminal theme": "终端主题",
  "Dark: {dark} · Light: {light}": "深色：{dark} · 浅色：{light}",
  Layout: "布局",
  "Display mode and mobile breakpoint": "显示模式和移动端断点",
  "Preferences apply to this browser. Push delivery preferences apply to this device.":
    "偏好设置应用于此浏览器。推送偏好设置应用于此设备。",
  "Automatic update checks": "自动检查更新",
  Enabled: "已启用",
  Disabled: "已停用",
  "Voice cleanup": "语音整理",
  "Rewrites a finished dictation with the server model":
    "使用服务器模型改写已完成的听写内容",
  "Terminal swipe": "滑动切换终端",
  "Swipe sideways with two or more fingers to change terminals":
    "用两指或多指左右滑动以切换终端",
  "Two fingers": "两指",
  "Three fingers": "三指",
  "Four fingers": "四指",
  "Reverse swipe direction": "反转滑动方向",
  "Swiping right moves to the next terminal": "向右滑动切换到下一个终端",
  "Swiping right reveals the previous terminal on the left":
    "向右滑动显示左侧的上一个终端",
  "Task notifications": "任务通知",
  "Agent needs input": "Agent 需要输入",
  "Task completed": "任务已完成",
  "Keyboard shortcuts": "键盘快捷键",
  "Presets, bindings, and help": "预设、绑定和帮助",
  "Mobile terminal shortcuts": "移动端终端快捷键",
  "{panel} panel · {side} side": "面板 {panel} 个 · 侧边 {side} 个",
  "Connection:": "连接：",
  "Changes require confirmation.": "更改需要确认。",
  "Changes are saved automatically.": "更改会自动保存。",
  Done: "完成",
  "Back to Configuration": "返回设置",

  // Appearance options
  Default: "默认",
  Blue: "蓝色",
  Teal: "青色",
  Green: "绿色",
  Amber: "琥珀色",
  Rose: "玫瑰色",
  Violet: "紫色",
  Session: "会话",
  Dark: "深色",
  Light: "浅色",
  System: "系统",
  "Default (Maple Mono NF CN)": "默认（Maple Mono NF CN）",

  // Agent integrations
  "Invalid integration list received from Herdr.":
    "从 Herdr 收到的集成列表无效。",
  "Ready to install": "可安装",
  "Up to date": "已是最新",
  "Update available": "有可用更新",
  "Changes apply to the Herdr server user's configuration, shared across its sessions. Integrations do not install agent applications. Start a new agent session after installation if reporting has not started. Versions refer to Herdr integration scripts, not agent applications. Missing API versions are supplemented by `herdr integration status` on the selected server's machine when the CLI matches the running Herdr version and integration state. The bridge or SSH account must use the same agent configuration as the Herdr server. Unavailable version information stays unknown. Available versions are bundled with that server, not checked online.":
    "更改将应用于 Herdr 服务器用户的配置，并在其所有会话间共享。集成不会安装 Agent 应用程序。如果安装后尚未开始上报，请启动新的 Agent 会话。版本号指 Herdr 集成脚本，而非 Agent 应用程序。当 CLI 与正在运行的 Herdr 版本和集成状态一致时，缺失的 API 版本会由所选服务器所在机器上的 `herdr integration status` 补充。桥接或 SSH 账户必须与 Herdr 服务器使用相同的 Agent 配置。无法获取的版本信息将保持未知。可用版本随该服务器一起打包，不会在线检查。",
  "Uninstall the {integration} integration on {destination}?":
    "要卸载 {destination} 上的 {integration} 集成吗？",
  "Update the {integration} integration on {destination}?":
    "要更新 {destination} 上的 {integration} 集成吗？",
  "Install the {integration} integration on {destination}?":
    "要在 {destination} 上安装 {integration} 集成吗？",
  "This changes the Herdr server user's agent configuration, shared across its sessions. It does not install or uninstall the agent application. Existing agent sessions may need to be restarted for the change to take effect.":
    "这会更改 Herdr 服务器用户的 Agent 配置，并在其所有会话间共享。它不会安装或卸载 Agent 应用程序。现有的 Agent 会话可能需要重启才能使更改生效。",
  "Uninstall completed for {integration}.": "{integration} 已卸载。",
  "Update completed for {integration}.": "{integration} 已更新。",
  "Install completed for {integration}.": "{integration} 已安装。",
  "Uninstall could not be confirmed: {error} Refresh status before trying again.":
    "无法确认卸载结果：{error} 请先刷新状态再重试。",
  "Update could not be confirmed: {error} Refresh status before trying again.":
    "无法确认更新结果：{error} 请先刷新状态再重试。",
  "Install could not be confirmed: {error} Refresh status before trying again.":
    "无法确认安装结果：{error} 请先刷新状态再重试。",
  "Could not load integrations: {error}": "无法加载集成：{error}",
  "Invalid integration result received from Herdr.":
    "从 Herdr 收到的集成结果无效。",
  "Version metadata is unavailable from the server API and CLI. Run `herdr integration status` on the server using the bridge or SSH account to inspect it.":
    "无法从服务器 API 和 CLI 获取版本元数据。请使用桥接或 SSH 账户在服务器上运行 `herdr integration status` 查看。",
  "Installed integration version": "已安装的集成版本",
  "Version unavailable": "版本不可用",
  "update to": "更新到",
  "Available integration version": "可用的集成版本",
  "Agent not detected": "未检测到 Agent",
  "Command not found: {command}": "找不到命令：{command}",
  "Agent not on PATH": "Agent 不在 PATH 中",
  "Update {integration} integration": "更新 {integration} 集成",
  "Install {integration} integration": "安装 {integration} 集成",
  Update: "更新",
  Install: "安装",
  Uninstall: "卸载",
  "Uninstall {integration} integration": "卸载 {integration} 集成",
  "Agent integrations": "Agent 集成",
  "About agent integrations": "关于 Agent 集成",
  "Refresh integrations": "刷新集成",
  "Applying integration change...": "正在应用集成更改…",
  "Loading integrations...": "正在加载集成…",
  "{error} If this Herdr server does not support integration management, update Herdr.":
    "{error} 如果此 Herdr 服务器不支持集成管理，请更新 Herdr。",
  "No agent integrations reported by Herdr.": "Herdr 未报告任何 Agent 集成。",
  "Other agents": "其他 Agent",

  // Keyboard shortcuts dialog
  Unassigned: "未分配",
  "That key cannot be recorded. Try another combination.":
    "无法录制该按键，请尝试其他组合。",
  "Choose a preset or customize shortcuts for this browser.":
    "选择预设，或为此浏览器自定义快捷键。",
  "Close keyboard shortcuts": "关闭键盘快捷键",
  "Active preset": "当前预设",
  "Automatic ({platform})": "自动（{platform}）",
  "New preset name": "新预设名称",
  "Save as": "另存为",
  Export: "导出",
  Import: "导入",
  Delete: "删除",
  "Preset files must be smaller than 100 KB.": "预设文件必须小于 100 KB。",
  "Delete “{name}”?": "要删除“{name}”吗？",
  "Delete preset": "删除预设",
  Cancel: "取消",
  "Detected {platform}. Edits save to this preset immediately.":
    "检测到 {platform}。编辑会立即保存到此预设。",
  "Detected {platform}. Editing a built-in preset creates a custom copy.":
    "检测到 {platform}。编辑内置预设会创建一份自定义副本。",
  "Search shortcuts": "搜索快捷键",
  "Search shortcuts...": "搜索快捷键…",
  "Edit {action}": "编辑“{action}”",
  Edit: "编辑",
  "Key combinations": "按键组合",
  "Keys for {action}": "“{action}”的按键",
  "Press keys (Esc cancels)": "请按键（Esc 取消）",
  Record: "录制",
  "Already used by: {actions}. Change that shortcut first.":
    "已被以下操作使用：{actions}。请先修改该快捷键。",
  ", ": "、",
  "Save binding": "保存绑定",
  Unassign: "取消分配",
  "Separate alternatives with a semicolon. Letter and number shortcuts use physical keys. For links, enter a modifier plus Click.":
    "多个备选项请用分号分隔。字母和数字快捷键按物理按键识别。对于链接，请输入修饰键加 Click。",
  "Separate alternatives with a semicolon. Letter and number shortcuts use physical keys. Escape and ordinary dialog navigation stay available.":
    "多个备选项请用分号分隔。字母和数字快捷键按物理按键识别。Esc 和常规对话框导航仍然可用。",
  "No matching shortcuts.": "没有匹配的快捷键。",
  "Navigation & native controls": "导航与原生控件",
  "Escape closes menus and dialogs or dismisses notifications. Tab moves focus; arrow keys and Enter navigate lists. In the recent tab switcher, use Up/Down and Enter, or release the modifier used to open it.":
    "Esc 可关闭菜单和对话框，或关闭通知。Tab 移动焦点；方向键和 Enter 用于在列表中导航。在最近标签页切换器中，使用上/下方向键和 Enter，或松开用于打开它的修饰键。",
  "Terminal copy uses the selected text; Ctrl+C remains terminal input unless reassigned. Page Up/Down follows the application or shell, while half-page shortcuts scroll terminal history. Native text editing and editor search navigation follow those applications. Browser and operating system shortcuts may take precedence over configured bindings.":
    "终端复制使用所选文本；除非重新分配，Ctrl+C 仍作为终端输入。Page Up/Down 由应用程序或 shell 处理，半页快捷键则滚动终端历史记录。原生文本编辑和编辑器搜索导航遵循相应应用程序的行为。浏览器和操作系统的快捷键可能优先于已配置的绑定。",
  "Touch controls have their own editor: Behavior & automation → Mobile terminal shortcuts configures the two shortcut rows and four side buttons.":
    "触控操作有单独的编辑器：在“行为 → 移动端终端快捷键”中配置两行快捷键和四个侧边按钮。",
  "Presets are saved in this browser. Export to use them elsewhere.":
    "预设保存在此浏览器中。导出后可在其他地方使用。",

  // Shortcut validation and presets
  "Use up to three shortcuts per action.": "每个操作最多使用三个快捷键。",
  "Use a key combination such as Ctrl+Alt+K. Escape is reserved for dismissal.":
    "请使用类似 Ctrl+Alt+K 的按键组合。Esc 保留用于关闭。",
  "Use a modified Click for terminal links and keyboard keys for other actions.":
    "终端链接请使用带修饰键的 Click，其他操作请使用键盘按键。",
  "Add Ctrl, Alt, or Cmd/Win to printable keys so typing remains available.":
    "请为可打印按键加上 Ctrl、Alt 或 Cmd/Win，以免影响正常输入。",
  "Choose a modifier for clicking links.": "请为点击链接选择一个修饰键。",
  "Global shortcuts need a modifier or a function key.":
    "全局快捷键需要修饰键或功能键。",
  "Your browser or operating system may reserve this combination. Use Record to check whether this page receives it.":
    "浏览器或操作系统可能已占用此组合。请使用“录制”检查此页面能否收到该按键。",
  "Invalid shortcut preset.": "快捷键预设无效。",
  "Preset names must contain 1 to 64 characters.":
    "预设名称必须包含 1 到 64 个字符。",
  "Unknown preset platform.": "未知的预设平台。",
  "Missing shortcut bindings.": "缺少快捷键绑定。",
  "This preset contains unknown actions.": "此预设包含未知操作。",
  "Conflicting shortcuts for {id}.": "{id} 的快捷键存在冲突。",
  "Browser storage is unavailable. Changes apply only until this page reloads; export a preset to keep them.":
    "浏览器存储不可用。更改仅在此页面重新加载前有效；请导出预设以保留更改。",
  "Unknown preset.": "未知预设。",
  "Keep up to 32 custom presets. Delete a preset before saving another.":
    "最多保留 32 个自定义预设。请先删除一个预设再保存新的预设。",
  "{name} custom": "{name}（自定义）",
  "Invalid keybindings preset JSON.": "快捷键预设 JSON 无效。",
  "Use a version 1 Herdr keybindings preset.":
    "请使用版本 1 的 Herdr 快捷键预设。",

  // Shortcut catalog
  Global: "全局",
  "Tabs & splits": "标签页与分屏",
  "Command menu": "命令菜单",
  Terminal: "终端",
  "Terminal composer": "终端输入框",
  "Open or close the command menu": "打开或关闭命令菜单",
  "Toggle the desktop sidebar": "切换桌面端侧边栏",
  "Toggle the Workspace Inspector": "切换工作区检查器",
  "Expand or restore the Inspector on desktop": "在桌面端展开或还原检查器",
  "Toggle Zen mode on desktop": "在桌面端切换禅模式",
  "Make all text and UI larger": "放大所有文字与界面",
  "Make all text and UI smaller": "缩小所有文字与界面",
  "Reset text and UI size": "重置文字与界面大小",
  "Enter or leave full screen, capturing browser shortcuts":
    "进入或退出全屏，同时捕获浏览器快捷键",
  "Open the recent tab switcher": "打开最近标签页切换器",
  "Search tabs and agents": "搜索标签页和 Agent",
  "Open Workspaces": "打开工作区",
  "Create a tab": "新建标签页",
  "Close the active split, or a tab with one terminal":
    "关闭当前分屏，或只有一个终端的标签页",
  "Switch to the previous tab": "切换到上一个标签页",
  "Switch to the next tab": "切换到下一个标签页",
  "Focus the split to the left": "聚焦左侧分屏",
  "Focus the split to the right": "聚焦右侧分屏",
  "Focus the split above": "聚焦上方分屏",
  "Focus the split below": "聚焦下方分屏",
  "Split the active terminal right": "向右拆分当前终端",
  "Split the active terminal down": "向下拆分当前终端",
  "Zoom or restore the active split": "最大化或还原当前分屏",
  "Switch to tab {number}": "切换到标签页 {number}",
  "Run numbered action {number} in the command menu":
    "运行命令菜单中的第 {number} 个操作",
  "Page up in the application or shell history":
    "在应用程序或 shell 历史记录中向上翻页",
  "Page down in the application or shell history":
    "在应用程序或 shell 历史记录中向下翻页",
  "Scroll history up half a page": "历史记录向上滚动半页",
  "Scroll history down half a page": "历史记录向下滚动半页",
  "Send multiline Enter to the agent": "向 Agent 发送多行换行",
  "Send Alt-modified Enter to the agent": "向 Agent 发送 Alt+Enter",
  "Send Ctrl-modified Enter to the agent": "向 Agent 发送 Ctrl+Enter",
  "Move to the beginning of the input line": "移动到输入行开头",
  "Move to the end of the input line": "移动到输入行末尾",
  "Delete to the beginning of the input line": "删除到输入行开头",
  "Copy selected terminal text": "复制所选终端文本",
  "Paste text or images": "粘贴文本或图片",
  "Open links or preview workspace paths": "打开链接或预览工作区路径",
  "Send the terminal composer draft": "发送终端输入框草稿",
  "Show or hide the prompt editor of an agent terminal":
    "显示或隐藏 Agent 终端的提示词编辑器",
  "Move focus between the terminal and its prompt editor":
    "在终端与其提示词编辑器之间切换焦点",
  "Open a local draft editor over the agent prompt. Leave off to type directly in the terminal.":
    "在 Agent 提示框上方打开本地草稿编辑器。关闭时直接在终端中输入。",
  "Prompt editor gets typing first": "打字优先进提示词编辑器",
  "While the prompt editor shows, letters go to it even when the terminal or nothing has the keyboard. Esc and Ctrl keys still reach the agent.":
    "编辑器显示时，即使焦点在终端或不在任何地方，打的字也进编辑器。Esc 和 Ctrl 组合键仍发给 Agent。",
  "Voice typing: hold to talk, tap to start or insert":
    "语音输入：按住说话，轻按开始或插入",
  "Speak to the agent through the host microphone: press to start, again to send":
    "通过主机麦克风对 Agent 说话：按一次开始，再按一次发送",

  // Shared labels
  Unknown: "未知",
  Agent: "Agent",
  Refresh: "刷新",
  Close: "关闭",
  Retry: "重试",
  Updated: "已更新",
  Workspace: "工作区",
  Copy: "复制",
  You: "你",
  "Full {role} message": "完整{role}消息",

  // Account and sharing
  Account: "账户",
  "Unknown browser": "未知浏览器",
  "{browser} on {os}": "{os} 上的 {browser}",
  "This browser uses Thyra directly on the host, without an account. Create accounts with `thyra user add` on the host.":
    "此浏览器直接在主机上使用 Thyra，不需要账户。请在主机上运行 `thyra user add` 创建账户。",
  "Instance admin": "实例管理员",
  Member: "成员",
  Passkeys: "通行密钥",
  Passkey: "通行密钥",
  "Used {time}": "{time}使用过",
  "Never used": "从未使用",
  "Passkeys need HTTPS or localhost": "通行密钥需要 HTTPS 或 localhost",
  "Add a passkey for {host}": "为 {host} 添加通行密钥",
  "Login sessions": "登录会话",
  "Sign out": "退出",
  "Request failed ({status})": "请求失败（{status}）",
  Email: "邮箱",
  "Could not load that picture.": "无法加载该头像。",
  Profile: "个人资料",
  "Upload picture": "上传头像",
  "Use {provider} picture": "使用 {provider} 头像",
  "Remove picture": "移除头像",
  "Sign-in methods": "登录方式",
  "Passkey name": "通行密钥名称",
  "Add another way to sign in first": "请先添加另一种登录方式",
  Unlink: "取消关联",
  "Link {provider}": "关联 {provider}",
  "Not verified yet": "尚未验证",
  "Email address added": "已添加邮箱地址",
  "Code sent to {email}": "发送到 {email} 的验证码",
  Verify: "验证",
  "Add an email address": "添加邮箱地址",
  "Send code": "发送验证码",
  "Sign out everywhere else": "退出其他所有设备",
  "This device": "此设备",
  "Terminal keyboard": "终端键盘",
  "Option key acts as Alt": "Option 键用作 Alt",
  "Left Option": "左 Option",
  "Right Option": "右 Option",
  "Both Option keys": "两个 Option 键",
  "Off (Option types characters)": "关闭（Option 输入特殊字符）",
  "Send browser shortcuts such as {keys} to the terminal (full screen; hold Escape to leave)":
    "将 {keys} 等浏览器快捷键发送到终端（全屏；按住 Esc 退出）",
  "Capture keyboard": "接管键盘",
  "Release keyboard": "释放键盘",

  // Administration
  Administration: "管理",
  Admin: "管理员",
  Users: "用户",
  Invited: "已邀请",
  "Manage {name}": "管理 {name}",
  "Enable account": "启用账户",
  "Disable account": "停用账户",
  "Sign out everywhere": "退出所有设备",
  "Remove account": "删除账户",
  "Remove {name}?": "删除 {name}？",
  "The account, its sign-in methods and sessions are deleted. This cannot be undone.":
    "将删除该账户及其登录方式和会话。此操作无法撤销。",
  "Never signed in": "从未登录",
  "Seen {time}": "{time}活跃",
  "No recent activity": "近期无活动",
  "1 session": "1 个会话",
  "{count} sessions": "{count} 个会话",
  "{provider}: {accounts}": "{provider}：{accounts}",
  Invitations: "邀请",
  "This server cannot send email: copy each invitation link and share it yourself.":
    "此服务器无法发送邮件：请复制邀请链接并自行发送。",
  "Email address": "邮箱地址",
  "Emailed to {email}; you can also share this link":
    "已发送邮件到 {email}；也可以直接分享此链接",
  "Not emailed: share this link with {email}":
    "未发送邮件：请把此链接发给 {email}",
  "Invited by {name}": "由 {name} 邀请",
  "Send again with a new link": "用新链接重新发送",
  "Make a new link": "生成新链接",
  "Revoke invitation": "撤销邀请",
  "No pending invitations.": "没有待接受的邀请。",
  "Sign-up": "注册",
  "Who can sign up": "谁可以注册",
  "Anyone who can reach this server can create an account.":
    "能访问此服务器的任何人都可以创建账户。",
  "Only invited people, and the domains below.":
    "仅限受邀者，以及以下域名的邮箱。",
  "Invite only": "仅限邀请",
  "Open sign-up": "开放注册",
  "Verified addresses in these domains can sign up even when sign-up is invite-only.":
    "即使仅限邀请，这些域名下已验证的邮箱也可以注册。",
  "Remove {domain}": "移除 {domain}",
  "Add domains": "添加域名",
  Add: "添加",
  "Not a domain: {entries}": "不是有效域名：{entries}",
  "No sign-in method": "未绑定登录方式",
  User: "用户",
  Activity: "活动",
  "Back to users": "返回用户列表",
  "Created {time}": "{time}创建",
  "No way to sign in: add an email address or a Tailscale login below, or send an invitation.":
    "无法登录：请在下方添加邮箱或 Tailscale 账号，或发送邀请。",
  "Not verified": "未验证",
  "Added {time}": "{time}添加",
  "Remove {method}": "移除 {method}",
  "Add email addresses": "添加邮箱",
  "Addresses you add count as verified: {name} signs in with a code sent to any of them, or with a Google, GitHub or Microsoft account that uses one.":
    "你添加的邮箱视为已验证：{name} 可以用发送到其中任一邮箱的验证码登录，也可以用使用该邮箱的 Google、GitHub 或 Microsoft 账号登录。",
  "Email addresses": "邮箱地址",
  "Separate several with commas, spaces or lines.":
    "多个地址用逗号、空格或换行分隔。",
  "Not an email address: {entries}": "不是有效邮箱：{entries}",
  "Tailscale login": "Tailscale 账号",
  "On the tailnet, the person with this Tailscale login signs in as {name} without a password.":
    "在 tailnet 中，使用此 Tailscale 账号的人会以 {name} 的身份自动登录。",
  "Remove the last sign-in method?": "移除最后一种登录方式？",
  "{name} will not be able to sign in until you add another method or send a new invitation. Browsers already signed in stay signed in.":
    "在你添加其他登录方式或发送新邀请之前，{name} 将无法登录。已登录的浏览器保持登录。",
} satisfies Record<string, string>;
