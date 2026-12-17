// 用正则批量修改图层名称。可以只改本页、整个文档或某一个页面，也可以只改根图层或连同子图层。
// 原名和替换结果直接列在面板右侧的表格里。
// 菜单：插件 → 批量重命名图层 → 批量重命名图层…
// 快捷键：control option R

var PREFS_KEY = 'cn.kylebing.batch-rename-layers.prefs'
var BUTTON_SWITCH = 3
var STATE_ON = 1
// 面板不走模态循环。模态期间脚本收不到按键，右侧表格就停在打开时的内容。
var activeRenameSession = null
// CocoaScript 认的是带字段名的结构，不是运行时那种 {CGPoint=dd}。
var RECT_TYPES = {
  CGPoint: '{CGPoint="x"d"y"d}',
  CGSize: '{CGSize="width"d"height"d}',
  CGRect: '{CGRect="origin"{CGPoint}"size"{CGSize}}',
  NSPoint: '{_NSPoint="x"d"y"d}',
  NSSize: '{_NSSize="width"d"height"d}',
  NSRect: '{_NSRect="origin"{_NSPoint}"size"{_NSSize}}',
  _NSPoint: '{_NSPoint="x"d"y"d}',
  _NSSize: '{_NSSize="width"d"height"d}',
  _NSRect: '{_NSRect="origin"{_NSPoint}"size"{_NSSize}}'
}

// 插件入口。出错时弹出说明，避免静默失败。
function onRun(context) {
  try {
    renameLayers(context)
  } catch (error) {
    var message = error && error.message ? String(error.message) : String(error)
    try {
      log('批量重命名图层: ' + message)
    } catch (ignore) {}
    ui().alert('批量重命名图层', message)
  }
}

// 反复打开面板，直到用户取消或替换完成。
function renameLayers(context) {
  if (typeof NSAlert === 'undefined') {
    ui().alert('批量重命名图层', '当前 Sketch 环境无法创建输入面板。')
    return
  }
  // 先补上 CGRect，否则创建输入框会抛 Objective-C 异常。
  ensureRects(context)

  var document = currentDocument(context)
  if (!document) {
    ui().alert('批量重命名图层', '请先打开一个 Sketch 文档。')
    return
  }
  if (!document.selectedPage) {
    ui().alert('批量重命名图层', '当前文档没有可编辑的页面。')
    return
  }

  presentPanel(context, document, loadPrefs())
}

// 点替换后才写回图层。正则无效或没有匹配时面板留着。
function commitRename(session) {
  var form = readForm(session.input)
  savePrefs({
    pattern: form.pattern,
    replacement: form.replacement,
    ignoreCase: form.ignoreCase,
    includeChildren: form.includeChildren,
    pageScope: form.pageScope,
    pageId: form.pageId
  })
  if (!form.pattern) {
    ui().alert('批量重命名图层', '请输入正则表达式。')
    return
  }
  var regex
  try {
    regex = compileRegex(form.pattern, form.ignoreCase)
  } catch (error) {
    var reason = error && error.message ? String(error.message) : String(error)
    ui().alert('正则无效', reason)
    return
  }
  var roots = rootsFor(session.document, form)
  var targets = collectTargets(roots, form.includeChildren)
  var changes = planRenames(targets, regex, form.replacement)
  var scopeText = describeScope(form, roots.length, targets.length)
  var edits = editsOnly(changes)
  if (!changes.length) {
    ui().alert('没有匹配', scopeText + '\n\n没有图层名称匹配该正则。')
    return
  }
  if (!edits.length) {
    ui().alert('名称不会变化', scopeText + '\n\n正则匹配到了 ' + changes.length + ' 个图层，但替换后的名称和原来一样。')
    return
  }
  var failed = applyRenames(session.context, edits)
  var done = edits.length - failed
  closeRenamePanel()
  if (failed > 0) {
    ui().message('已修改 ' + done + ' 个图层，' + failed + ' 个未能修改')
  } else {
    ui().message('已修改 ' + done + ' 个图层')
  }
}

// 读取上次的正则、替换文本和范围，方便连续改名。
function loadPrefs() {
  var prefs = defaultPrefs()
  var Settings = require('sketch/settings')
  var stored = Settings.settingForKey(PREFS_KEY)
  if (typeof stored === 'string') {
    try {
      stored = JSON.parse(stored)
    } catch (error) {
      stored = null
    }
  }
  if (!stored || typeof stored !== 'object') return prefs
  if (typeof stored.pattern === 'string' || stored.pattern) prefs.pattern = jsString(stored.pattern)
  if (typeof stored.replacement === 'string' || stored.replacement) {
    prefs.replacement = jsString(stored.replacement)
  }
  prefs.ignoreCase = !!stored.ignoreCase
  prefs.includeChildren = !!stored.includeChildren
  if (stored.pageScope === 'current' || stored.pageScope === 'document' || stored.pageScope === 'page') {
    prefs.pageScope = stored.pageScope
  }
  if (typeof stored.pageId === 'string' || stored.pageId) prefs.pageId = jsString(stored.pageId)
  return prefs
}

// 把面板里的选项记到插件设置。
function savePrefs(prefs) {
  var Settings = require('sketch/settings')
  Settings.setSettingForKey(PREFS_KEY, {
    pattern: prefs.pattern,
    replacement: prefs.replacement,
    ignoreCase: !!prefs.ignoreCase,
    includeChildren: !!prefs.includeChildren,
    pageScope: prefs.pageScope || 'current',
    pageId: prefs.pageId || ''
  })
}

// 第一次打开时的空表单。
function defaultPrefs() {
  return {
    pattern: '',
    replacement: '',
    ignoreCase: false,
    includeChildren: false,
    pageScope: 'current',
    pageId: ''
  }
}

// 非模态面板。runModal 会卡住脚本，按键进不来，右侧表格就不会变。
function presentPanel(context, document, prefs) {
  closeRenamePanel()
  var coscript = currentCoscript()
  if (coscript && coscript.setShouldKeepAround) coscript.setShouldKeepAround(true)

  var formWidth = 300
  var listWidth = 460
  var formHeight = 288
  var pad = 16
  var infoHeight = 56
  var buttonHeight = 28
  var width = pad + formWidth + 16 + listWidth + pad
  var height = pad + buttonHeight + 12 + formHeight + 8 + infoHeight + pad
  var formY = pad + buttonHeight + 12
  var infoY = formY + formHeight + 8

  var panel = NSPanel.alloc().initWithContentRect_styleMask_backing_defer(
    NSMakeRect(0, 0, width, height),
    1 | 2,
    2,
    false
  )
  panel.setTitle('批量重命名图层')
  // 浮在文档上面，点画布时也不要自动藏起来。
  try { panel.setLevel(3) } catch (error) {}
  try { panel.setHidesOnDeactivate(false) } catch (error) {}
  panel.setReleasedWhenClosed(false)

  var patternField = makeField(prefs.pattern, NSMakeRect(64, 250, formWidth - 64, 24))
  var replaceField = makeField(prefs.replacement, NSMakeRect(64, 210, formWidth - 64, 24))
  var ignoreCase = makeCheckbox('忽略大小写', NSMakeRect(0, 168, formWidth, 24), prefs.ignoreCase)
  var scope = NSPopUpButton.alloc().initWithFrame(NSMakeRect(64, 130, formWidth - 64, 26))
  var pageMenu = NSPopUpButton.alloc().initWithFrame(NSMakeRect(64, 90, formWidth - 64, 26))
  var resultList = makeResultTable(0, 0, listWidth, formHeight)
  var form = NSView.alloc().initWithFrame(NSMakeRect(pad, formY, formWidth, formHeight))

  patternField.setPlaceholderString('Rectangle (\\d+)')
  replaceField.setPlaceholderString('矩形 $1')
  scope.setFont(NSFont.systemFontOfSize(13))
  scope.addItemWithTitle('仅根图层')
  scope.addItemWithTitle('包含子图层')
  scope.selectItemAtIndex(prefs.includeChildren ? 1 : 0)
  pageMenu.setFont(NSFont.systemFontOfSize(13))
  var pageIds = fillPageMenu(pageMenu, document, prefs)

  form.addSubview(makeLabel('正则', NSMakeRect(0, 253, 56, 18)))
  form.addSubview(patternField)
  form.addSubview(makeLabel('替换为', NSMakeRect(0, 213, 56, 18)))
  form.addSubview(replaceField)
  form.addSubview(ignoreCase)
  form.addSubview(makeLabel('范围', NSMakeRect(0, 134, 56, 18)))
  form.addSubview(scope)
  form.addSubview(makeLabel('页面', NSMakeRect(0, 94, 56, 18)))
  form.addSubview(pageMenu)
  form.addSubview(makeHelp(
    '包含子图层会改内部所有图层，组件实例只改实例名。',
    NSMakeRect(0, 8, formWidth, 68)
  ))
  var content = panel.contentView()
  var info = makeHelp(
    selectionHint(document) +
      '\n右侧表格左边是原名，右边是替换后的名称。捕获组用 $1、$2，字面量 $ 写成 $$。不要加两端的斜杠。',
    NSMakeRect(pad, infoY, width - pad * 2, infoHeight)
  )
  info.setAlignment(0)
  resultList.view.setFrame(NSMakeRect(pad + formWidth + 16, formY, listWidth, formHeight))
  var cancelButton = makePushButton('取消', NSMakeRect(width - pad - 176, pad, 80, buttonHeight))
  var applyButton = makePushButton('替换', NSMakeRect(width - pad - 88, pad, 80, buttonHeight))
  try { applyButton.setKeyEquivalent('\r') } catch (error) {}
  content.addSubview(info)
  content.addSubview(form)
  content.addSubview(resultList.view)
  content.addSubview(cancelButton)
  content.addSubview(applyButton)

  var input = {
    patternField: patternField,
    replaceField: replaceField,
    ignoreCase: ignoreCase,
    scope: scope,
    pageMenu: pageMenu,
    pageIds: pageIds,
    // 正在键入、还没结束编辑时，stringValue 仍是旧文字，这里记下最新内容。
    live: { pattern: null, replacement: null }
  }
  var lastKey = null
  var refreshList = function () {
    var form = readForm(input)
    var key = form.pattern + '\n' + form.replacement + '\n' + (form.ignoreCase ? 1 : 0) + '\n' + (form.includeChildren ? 1 : 0) + '\n' + form.pageScope + '\n' + form.pageId
    if (key === lastKey) return
    lastKey = key
    showMatches(resultList, document, form)
  }
  refreshList()
  // 正则和替换为每次按键都刷新。计时器读字段编辑器里的最新文字，避免 stringValue 还是旧的。
  var liveTarget = bindLiveRefresh(input, refreshList)
  var session = {
    context: context,
    document: document,
    panel: panel,
    input: input,
    timer: null,
    liveTarget: liveTarget,
    coscript: coscript,
    closing: false
  }
  var pinned = false
  // 用 CocoaScript 的一次性间隔。NSTimer 打不进脚本，模态时更不会触发。
  session.timer = startListTimer(coscript, function () {
    try {
      refreshList()
      if (!pinned && resultList.pinTop) {
        resultList.pinTop()
        pinned = true
      }
    } catch (error) {}
  }, function () { return session.closing })
  activeRenameSession = session
  bindPanelActions(session, applyButton, cancelButton)
  panel.center()
  panel.makeKeyAndOrderFront(null)
  try { NSApp.activateIgnoringOtherApps(true) } catch (error) {}
  try { panel.makeFirstResponder(patternField) } catch (error) {}
}

// 关掉面板并放开脚本，避免插件一直占着 Sketch。
function closeRenamePanel() {
  var session = activeRenameSession
  if (!session || session.closing) return
  session.closing = true
  if (session.timer && session.timer.invalidate) session.timer.invalidate()
  if (session.liveTarget) {
    try { NSNotificationCenter.defaultCenter().removeObserver(session.liveTarget) } catch (error) {}
  }
  if (session.panelTarget) {
    try { NSNotificationCenter.defaultCenter().removeObserver(session.panelTarget) } catch (error) {}
  }
  try { session.panel.close() } catch (error) {}
  if (session.coscript && session.coscript.setShouldKeepAround) {
    try { session.coscript.setShouldKeepAround(false) } catch (error) {}
  }
  if (activeRenameSession === session) activeRenameSession = null
}

// 替换、取消和点窗口关闭按钮都走这里。
function bindPanelActions(session, applyButton, cancelButton) {
  var className = 'BatchRenamePanel' + String(NSUUID.UUID().UUIDString()).split('-').join('')
  var description = MOClassDescription.allocateDescriptionForClassWithName_superclass(className, NSObject)
  description.addInstanceMethodWithSelector_function(NSSelectorFromString('apply:'), function () {
    try { commitRename(session) } catch (error) {
      ui().alert('批量重命名图层', error && error.message ? String(error.message) : String(error))
    }
  })
  description.addInstanceMethodWithSelector_function(NSSelectorFromString('cancel:'), function () {
    closeRenamePanel()
  })
  description.addInstanceMethodWithSelector_function(NSSelectorFromString('windowWillClose:'), function () {
    closeRenamePanel()
  })
  var klass = description.registerClass()
  var target = klass.alloc().init()
  session.panelTarget = target
  applyButton.setTarget(target)
  applyButton.setAction(NSSelectorFromString('apply:'))
  cancelButton.setTarget(target)
  cancelButton.setAction(NSSelectorFromString('cancel:'))
  try {
    NSNotificationCenter.defaultCenter().addObserver_selector_name_object(
      target,
      NSSelectorFromString('windowWillClose:'),
      'NSWindowWillCloseNotification',
      session.panel
    )
  } catch (error) {}
}

// CocoaScript 注入的 coscript；没有时再向 COScript 要当前这次运行。
function currentCoscript() {
  try {
    if (typeof coscript !== 'undefined' && coscript && coscript.setShouldKeepAround) return coscript
  } catch (error) {}
  try {
    if (typeof COScript !== 'undefined' && COScript.currentCOScript) return COScript.currentCOScript()
  } catch (error) {}
  return null
}

// 读出当前表单。正在输入时用字段编辑器里的文字，否则 stringValue 还是旧的。
function readForm(input) {
  var page = readPageChoice(input)
  return {
    pattern: controlString(input.patternField, input.live, 'pattern'),
    replacement: controlString(input.replaceField, input.live, 'replacement'),
    ignoreCase: readInt(readMember(input.ignoreCase, 'state')) === STATE_ON,
    includeChildren: readInt(readMember(input.scope, 'indexOfSelectedItem')) === 1,
    pageScope: page.pageScope,
    pageId: page.pageId,
    pageName: page.pageName
  }
}

// 页面菜单：0 本页，1 整个文档，后面是文档里的各个页面。
function readPageChoice(input) {
  var index = readInt(readMember(input.pageMenu, 'indexOfSelectedItem'))
  if (index === 1) return { pageScope: 'document', pageId: '', pageName: '整个文档' }
  var pageId = input.pageIds && input.pageIds[index] ? String(input.pageIds[index]) : ''
  if (!pageId) return { pageScope: 'current', pageId: '', pageName: '本页' }
  var title = ''
  try { title = jsString(input.pageMenu.itemAtIndex(index).title()) } catch (error) {}
  return { pageScope: 'page', pageId: pageId, pageName: title || '选定页面' }
}

// 本页、整个文档，以及每一个页面。返回和菜单下标对齐的页面 id。
function fillPageMenu(popup, document, prefs) {
  popup.removeAllItems()
  var ids = [null, null]
  popup.addItemWithTitle('本页')
  popup.addItemWithTitle('整个文档')
  var menu = popup.menu()
  try {
    menu.addItem(NSMenuItem.separatorItem())
  } catch (error) {
    var divider = NSMenuItem.alloc().initWithTitle_action_keyEquivalent('—', null, '')
    divider.setEnabled(false)
    menu.addItem(divider)
  }
  ids.push(null)
  var pages = toArray(document.pages)
  var selectedIndex = prefs.pageScope === 'document' ? 1 : 0
  var index
  for (index = 0; index < pages.length; index++) {
    var page = pages[index]
    var id = page && page.id ? String(page.id) : ''
    var title = page && page.name ? String(page.name) : '未命名页面'
    popup.addItemWithTitle(title)
    ids.push(id)
    if (prefs.pageScope === 'page' && prefs.pageId && id === String(prefs.pageId)) selectedIndex = ids.length - 1
  }
  var count = readInt(readMember(popup, 'numberOfItems'))
  if (selectedIndex < 0 || selectedIndex >= count) selectedIndex = 0
  popup.selectItemAtIndex(selectedIndex)
  return ids
}

// 优先取正在编辑的内容。live 是按键回调里记下的最新字符串。
function controlString(control, live, slot) {
  var editing = fieldEditorString(control)
  if (editing != null) return editing
  if (live && slot && live[slot] != null && controlIsEditing(control)) return live[slot]
  return jsString(readMember(control, 'stringValue'))
}

// 正在键入时文字在字段编辑器里。没在编辑这个框时返回 null，改读 stringValue。
function fieldEditorString(control) {
  var editor = readMember(control, 'currentEditor')
  if (editorBelongsTo(editor, control)) {
    var text = editorString(editor)
    if (text != null) return text
  }
  var window = readMember(control, 'window')
  var first = readMember(window, 'firstResponder')
  if (!editorBelongsTo(first, control)) return null
  return editorString(first)
}

// 这个输入框是不是当前正在键入的那个。
function controlIsEditing(control) {
  if (editorBelongsTo(readMember(control, 'currentEditor'), control)) return true
  var window = readMember(control, 'window')
  return editorBelongsTo(readMember(window, 'firstResponder'), control)
}

// 字段编辑器的 delegate 才是正在编辑的输入框，避免把另一个框的文字读过来。
function editorBelongsTo(editor, control) {
  if (isMissing(editor) || isMissing(control)) return false
  if (sameControl(editor, control)) return true
  return sameControl(readMember(editor, 'delegate'), control)
}

// 编辑器的 string 有时是方法，有时桥接成已经取好的字符串。
function editorString(editor) {
  if (isMissing(editor)) return null
  var text = readMember(editor, 'string')
  if (!isMissing(text) && typeof text !== 'function') return jsString(text)
  var storage = readMember(editor, 'textStorage')
  text = readMember(storage, 'string')
  if (!isMissing(text) && typeof text !== 'function') return jsString(text)
  return null
}

// null、undefined，以及桥接里的空对象。
function isMissing(value) {
  if (value == null) return true
  try {
    var className = String(value.class())
    if (className === 'MONil' || className === 'NSNull') return true
  } catch (error) {}
  return false
}

// 读对象成员。CocoaScript 里取出的方法没有 call，必须按对象.方法() 来调。
function readMember(object, name) {
  if (object == null) return null
  try {
    var value = object[name]
    if (typeof value === 'function') return object[name]()
    return value
  } catch (error) {
    return null
  }
}

// 按键、勾选、切换范围时立刻刷新右侧表格。
function bindLiveRefresh(input, refresh) {
  try {
    var className = 'BatchRenameLive' + String(NSUUID.UUID().UUIDString()).split('-').join('')
    var description = MOClassDescription.allocateDescriptionForClassWithName_superclass(className, NSObject)
    if (!description) return null
    var onEdit = function (notification) {
      try { captureLiveText(input, notification) } catch (error) {}
      try { refresh() } catch (error) {}
    }
    // 声明一个参数，桥接才会把通知对象传进来。
    if (!description.addInstanceMethodWithSelector_function(NSSelectorFromString('controlTextDidChange:'), onEdit)) {
      return null
    }
    var onChange = function () {
      try { refresh() } catch (error) {}
    }
    if (!description.addInstanceMethodWithSelector_function(NSSelectorFromString('changed:'), onChange)) return null
    var klass = description.registerClass()
    if (!klass) return null
    var target = klass.alloc().init()
    input.patternField.setDelegate(target)
    input.replaceField.setDelegate(target)
    observeTextChange(target, input.patternField)
    observeTextChange(target, input.replaceField)
    input.ignoreCase.setTarget(target)
    input.ignoreCase.setAction(NSSelectorFromString('changed:'))
    input.scope.setTarget(target)
    input.scope.setAction(NSSelectorFromString('changed:'))
    input.pageMenu.setTarget(target)
    input.pageMenu.setAction(NSSelectorFromString('changed:'))
    return target
  } catch (error) {
    return null
  }
}

// 正则和替换为都监听文字变化，不依赖是不是字段代理。
function observeTextChange(target, control) {
  var center = NSNotificationCenter.defaultCenter()
  var selector = NSSelectorFromString('controlTextDidChange:')
  var name = 'NSControlTextDidChangeNotification'
  try {
    center.addObserver_selector_name_object(target, selector, name, control)
    return
  } catch (error) {}
  try {
    center.addObserver_selector_name_object_(target, selector, name, control)
  } catch (error) {}
}

// 从文本变化通知里取出正在编辑的控件和最新字符串。
function captureLiveText(input, notification) {
  if (!notification) return
  var control = readMember(notification, 'object')
  var text = notificationEditorString(notification)
  if (text == null || !control) return
  if (sameControl(control, input.patternField)) input.live.pattern = text
  else if (sameControl(control, input.replaceField)) input.live.replacement = text
}

// 通知的 userInfo 里带着字段编辑器。
function notificationEditorString(notification) {
  var info = readMember(notification, 'userInfo')
  if (info && info.objectForKey) {
    try {
      var text = editorString(info.objectForKey('NSFieldEditor'))
      if (text != null) return text
    } catch (error) {}
  }
  return fieldEditorString(readMember(notification, 'object'))
}

// 桥接每次可能包出不同的 JavaScript 对象，用指针相等判断是不是同一个控件。
function sameControl(a, b) {
  if (!a || !b) return false
  if (a === b) return true
  try {
    if (a.isEqual && a.isEqual(b)) return true
  } catch (error) {}
  return false
}

// 每 0.12 秒读一次两个输入框。关掉面板后不再预约下一次。
function startListTimer(coscript, refresh, isClosed) {
  if (!coscript || !coscript.scheduleWithInterval_jsFunction) return null
  var pending = null
  var arm = function () {
    if (isClosed()) return
    try {
      pending = coscript.scheduleWithInterval_jsFunction(0.12, function (handle) {
        if (isClosed()) {
          try { if (handle && handle.cancel) handle.cancel() } catch (error) {}
          return
        }
        try { refresh() } catch (error) {}
        if (!isClosed()) arm()
      })
    } catch (error) {}
  }
  arm()
  return {
    invalidate: function () {
      try { if (pending && pending.cancel) pending.cancel() } catch (error) {}
      pending = null
    }
  }
}

// 右侧表格。优先用系统表格；绑不上数据时退回自己排的两列。
function makeResultTable(x, y, width, height) {
  try {
    var bound = makeBoundTable(x, y, width, height)
    if (bound) {
      try { log('批量重命名图层: 使用系统表格') } catch (error) {}
      return bound
    }
  } catch (error) {
    try { log('批量重命名图层: 手排表格 ' + error) } catch (ignore) {}
  }
  return makeManualTable(x, y, width, height)
}

// 系统表格：左列原名，右列替换后的名称。表头固定，文字左对齐。
function makeBoundTable(x, y, width, height) {
  var chrome = makeTableChrome(x, y, width, height)
  var table = NSTableView.alloc().initWithFrame(NSMakeRect(0, 0, width - 2, chrome.tableHeight))
  var columnWidth = Math.floor((width - 28) / 2)
  var fromColumn = makeBoundColumn('from', '原名', columnWidth, 'match')
  var toColumn = makeBoundColumn('to', '将要替换成的名', columnWidth, 'result')
  table.addTableColumn(fromColumn)
  table.addTableColumn(toColumn)
  table.setRowHeight(22)
  table.setIntercellSpacing(NSMakeSize(8, 2))
  table.setColumnAutoresizingStyle(1)
  table.setAllowsColumnReordering(0)
  table.setAllowsColumnResizing(1)
  table.setAllowsColumnSelection(0)
  table.setGridStyleMask(1)
  table.setUsesAlternatingRowBackgroundColors(1)

  var controller = NSArrayController.alloc().init()
  bindValue(table, 'content', controller, 'arrangedObjects')
  bindValue(fromColumn, 'value', controller, 'arrangedObjects.from')
  bindValue(toColumn, 'value', controller, 'arrangedObjects.to')

  // 还没放进窗口时也要能读到行数，读不到就改用手排表格。
  controller.setContent(tableRows([{ from: 'probe-from', to: 'probe-to' }]))
  table.reloadData()
  if (readInt(table.numberOfRows()) !== 1) throw new Error('表格没有绑定到数据')
  controller.setContent(tableRows([]))
  table.reloadData()

  chrome.scroll.setDocumentView(table)
  return {
    view: chrome.view,
    fill: function (plan) {
      chrome.status.setStringValue(statusText(plan))
      var rows = plan.changes ? listedChanges(plan.changes) : []
      controller.setContent(tableRows(rows))
      table.reloadData()
      if (rows.length) table.scrollRowToVisible(0)
    },
    pinTop: function () {
      if (readInt(table.numberOfRows()) > 0) table.scrollRowToVisible(0)
    }
  }
}

// 一列：标题、左对齐、尾部省略，原名灰色，新名称蓝色。
function makeBoundColumn(identifier, title, width, kind) {
  var column = NSTableColumn.alloc().initWithIdentifier(identifier)
  column.setWidth(width)
  column.setMinWidth(72)
  column.setEditable(0)
  column.setResizingMask(3)
  var header = column.headerCell()
  header.setStringValue(title)
  header.setAlignment(0)
  header.setFont(NSFont.boldSystemFontOfSize(11))
  try { header.setTextColor(listColor(kind)) } catch (error) {}
  var cell = column.dataCell()
  cell.setAlignment(0)
  cell.setFont(listFont())
  cell.setTextColor(listColor(kind))
  cell.setWraps(0)
  cell.setScrollable(0)
  cell.setLineBreakMode(4)
  try { cell.setUsesSingleLineMode(1) } catch (error) {}
  return column
}

// 把 {from, to} 收成表格数据源能读的字典。
function tableRows(rows) {
  var content = NSMutableArray.alloc().init()
  var index
  for (index = 0; index < rows.length; index++) {
    var row = NSMutableDictionary.alloc().init()
    row.setObject_forKey_(String(rows[index].from), 'from')
    row.setObject_forKey_(String(rows[index].to), 'to')
    content.addObject(row)
  }
  return content
}

// 绑定列或表格内容。两种桥接名字都试一次。
function bindValue(target, binding, object, keyPath) {
  var options = NSMutableDictionary.alloc().init()
  try {
    target.bind_toObject_withKeyPath_options(binding, object, keyPath, options)
    return
  } catch (error) {}
  target.bind_toObject_withKeyPath_options_(binding, object, keyPath, options)
}

// 手排的两列表格。系统表格不可用时用这个。
function makeManualTable(x, y, width, height) {
  var chrome = makeTableChrome(x, y, width, height)
  var columnWidth = width - 16
  return {
    view: chrome.view,
    fill: function (plan) {
      chrome.status.setStringValue(statusText(plan))
      var content = makeTableDocument(columnWidth, chrome.tableHeight, plan)
      chrome.scroll.setDocumentView(content)
      pinDocumentTop(content, chrome.tableHeight)
    },
    pinTop: function () {
      var content = chrome.scroll.documentView()
      if (content) pinDocumentTop(content, chrome.tableHeight)
    }
  }
}

// 说明在上，表格滚动区域在下。
function makeTableChrome(x, y, width, height) {
  var statusHeight = 58
  var tableHeight = height - statusHeight - 4
  var view = NSView.alloc().initWithFrame(NSMakeRect(x, y, width, height))
  var status = makeStatusLabel(NSMakeRect(0, tableHeight + 4, width, statusHeight))
  var scroll = NSScrollView.alloc().initWithFrame(NSMakeRect(0, 0, width, tableHeight))
  scroll.setHasVerticalScroller(1)
  scroll.setHasHorizontalScroller(0)
  scroll.setAutohidesScrollers(1)
  scroll.setBorderType(2)
  scroll.setDrawsBackground(1)
  try { scroll.setBackgroundColor(NSColor.textBackgroundColor()) } catch (error) {}
  view.addSubview(scroll)
  view.addSubview(status)
  return { view: view, status: status, scroll: scroll, tableHeight: tableHeight }
}

// 非翻转视图的原点在左下，滚到内容顶部才先看到第一行。
function pinDocumentTop(content, visibleHeight) {
  try {
    var contentHeight = content.frame().size.height
    if (contentHeight > visibleHeight) content.scrollPoint(NSMakePoint(0, contentHeight - visibleHeight))
  } catch (error) {}
}

// 说明放在表格上方。匹配数量、空结果和正则错误都走这里。
function statusText(plan) {
  if (plan.message) return plan.message
  if (plan.changes.length > 100) return plan.header + '，表格显示前 100 个'
  return plan.header
}

// 表格说明，左对齐，过长时在框内换行。
function makeStatusLabel(frame) {
  var label = NSTextField.alloc().initWithFrame(frame)
  label.setStringValue('')
  label.setBezeled(0)
  label.setDrawsBackground(0)
  label.setEditable(0)
  label.setSelectable(0)
  label.setFont(NSFont.systemFontOfSize(11))
  label.setAlignment(0)
  try {
    label.setTextColor(NSColor.tertiaryLabelColor())
    label.cell().setWraps(1)
    label.cell().setScrollable(0)
    label.cell().setLineBreakMode(0)
  } catch (error) {}
  return label
}

// 表头加数据行。内容比可视区域矮时也撑满，表头才会停在上沿。
function makeTableDocument(width, viewHeight, plan) {
  var rows = plan.changes ? listedChanges(plan.changes) : []
  var rowHeight = 22
  var headerHeight = 24
  var height = headerHeight + rows.length * rowHeight
  if (height < viewHeight) height = viewHeight
  var content = NSView.alloc().initWithFrame(NSMakeRect(0, 0, width, height))
  var y = height - headerHeight
  content.addSubview(makeTableRow(0, y, width, headerHeight, '原名', '将要替换成的名', true))
  var rule = NSBox.alloc().initWithFrame(NSMakeRect(0, y - 1, width, 1))
  rule.setBoxType(2)
  content.addSubview(rule)
  var index
  for (index = 0; index < rows.length; index++) {
    y -= rowHeight
    content.addSubview(makeTableRow(0, y, width, rowHeight, rows[index].from, rows[index].to, false))
  }
  return content
}

// 一行两列，都靠左，文字贴着行的下沿，避免两列叠在一起。
function makeTableRow(x, y, width, height, from, to, header) {
  var row = NSView.alloc().initWithFrame(NSMakeRect(x, y, width, height))
  var gap = 10
  var column = Math.floor((width - gap) / 2)
  var textY = 3
  var textHeight = height - 6
  row.addSubview(makeTableCell(from, NSMakeRect(6, textY, column - 8, textHeight), 'match', header))
  row.addSubview(makeTableCell(to, NSMakeRect(column + gap, textY, column - 8, textHeight), 'result', header))
  return row
}

// 单行文本，尾部省略，画不进旁边那一列。
function makeTableCell(text, frame, kind, header) {
  var label = NSTextField.alloc().initWithFrame(frame)
  label.setStringValue(text == null ? '' : String(text))
  label.setBezeled(0)
  label.setDrawsBackground(0)
  label.setEditable(0)
  label.setSelectable(0)
  label.setAlignment(0)
  label.setFont(header ? NSFont.boldSystemFontOfSize(11) : listFont())
  label.setTextColor(listColor(kind))
  try {
    var cell = label.cell()
    cell.setUsesSingleLineMode(1)
    cell.setWraps(0)
    cell.setScrollable(0)
    cell.setLineBreakMode(4)
  } catch (error) {}
  return label
}

// 结果列表用小一号的等宽字体。
function listFont() {
  try {
    var font = NSFont.fontWithName_size('Menlo', 11)
    if (font) return font
  } catch (error) {}
  return NSFont.systemFontOfSize(11)
}

// 多行说明，放在左侧表单下面。
function makeHelp(text, frame) {
  var label = makeLabel(text, frame)
  label.setAlignment(0)
  label.setFont(NSFont.systemFontOfSize(11))
  try {
    label.cell().setWraps(1)
    label.cell().setScrollable(0)
  } catch (error) {}
  return label
}

// 算出当前要展示的匹配。message 有值时只显示说明。
function matchPlan(document, form) {
  if (!form.pattern) return { message: '输入正则后，表格会列出原名和替换后的名称。' }
  // 状态里带上正在输入的正则，括号等符号一变，说明文字就会变。
  var shown = '正则 ' + clip(form.pattern, 42)
  var regex
  try {
    regex = compileRegex(form.pattern, form.ignoreCase)
  } catch (error) {
    var reason = error && error.message ? String(error.message) : String(error)
    return { message: shown + '\n正则无效\n' + reason }
  }
  var roots = rootsFor(document, form)
  var targets = collectTargets(roots, form.includeChildren)
  var changes = planRenames(targets, regex, form.replacement)
  var header = describeScope(form, roots.length, targets.length)
  if (!changes.length) return { message: shown + '\n' + header + '\n没有图层名称匹配该正则。' }
  var changed = editsOnly(changes).length
  var summary = shown + '\n' + header + '\n匹配 ' + changes.length + ' 个'
  if (changed === 0) summary += '，替换后名称不变'
  else summary += '，将修改 ' + changed + ' 个'
  return { header: summary, changes: changes }
}

// 按当前表单刷新右侧表格。
function showMatches(table, document, form) {
  table.fill(matchPlan(document, form))
}

// 列表里最多放 100 对，过长的名字换行前先截断。
function listedChanges(changes) {
  var limit = changes.length < 100 ? changes.length : 100
  var listed = []
  var index
  for (index = 0; index < limit; index++) {
    listed.push({
      from: clip(changes[index].from, 120),
      to: clip(changes[index].to, 120)
    })
  }
  return listed
}

// 原名用次要灰色，替换结果用蓝色，说明用更淡的灰色。
function listColor(kind) {
  try {
    if (kind === 'match') return NSColor.secondaryLabelColor()
    if (kind === 'result') return NSColor.systemBlueColor()
    return NSColor.tertiaryLabelColor()
  } catch (error) {
    if (kind === 'match') return NSColor.colorWithCalibratedRed_green_blue_alpha(0.42, 0.42, 0.45, 1)
    if (kind === 'result') return NSColor.colorWithCalibratedRed_green_blue_alpha(0.08, 0.42, 0.84, 1)
    return NSColor.colorWithCalibratedRed_green_blue_alpha(0.55, 0.55, 0.58, 1)
  }
}

// 右侧对齐的说明标签，给输入框当标题。
function makeLabel(text, frame) {
  var label = NSTextField.alloc().initWithFrame(frame)
  label.setStringValue(text)
  label.setBezeled(false)
  label.setDrawsBackground(false)
  label.setEditable(false)
  label.setSelectable(false)
  label.setFont(NSFont.systemFontOfSize(13))
  label.setAlignment(1)
  return label
}

// 单行输入框，用等宽字体方便看正则。
function makeField(text, frame) {
  var field = NSTextField.alloc().initWithFrame(frame)
  field.setStringValue(text || '')
  field.setFont(fieldFont())
  return field
}

// 面板底部的替换和取消。
function makePushButton(title, frame) {
  var button = NSButton.alloc().initWithFrame(frame)
  button.setTitle(title)
  button.setBezelStyle(1)
  button.setFont(NSFont.systemFontOfSize(13))
  return button
}

// 开关按钮。checked 为真时初始勾选。
function makeCheckbox(title, frame, checked) {
  var button = NSButton.alloc().initWithFrame(frame)
  button.setButtonType(BUTTON_SWITCH)
  button.setTitle(title)
  button.setState(checked ? STATE_ON : 0)
  button.setFont(NSFont.systemFontOfSize(13))
  return button
}

// Menlo 不存在时退回系统字体。
function fieldFont() {
  try {
    var font = NSFont.fontWithName_size('Menlo', 12)
    if (font) return font
  } catch (error) {}
  return NSFont.systemFontOfSize(13)
}

// 把 Cocoa 字符串转成 JavaScript 字符串。
function jsString(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  try {
    if (value.UTF8String) return String(value.UTF8String())
  } catch (error) {}
  return String(value)
}

// 读面板返回的整数。读不到时按 0。
function readInt(value) {
  var number = parseInt(value, 10)
  if (isNaN(number)) return 0
  return number
}

// 说明选区和页面范围怎么配合。选中图层只在「本页」时作为起点。
function selectionHint(document) {
  var selected = document.selectedLayers
  var count = selected ? readInt(selected.length) : 0
  if (count > 0) {
    return '当前选中 ' + count + ' 个图层。「本页」从这些图层开始，整个文档或指定页面则按页面扫描。'
  }
  return '页面可选本页、整个文档，或下面列出的某一个页面。'
}

// 本页沿用选区；整个文档和指定页面从对应页面的顶层图层开始。
function rootsFor(document, form) {
  if (!form || (form.pageScope !== 'document' && form.pageScope !== 'page')) {
    var selected = document.selectedLayers
    var selectedCount = selected ? readInt(selected.length) : 0
    if (selectedCount > 0) return outermost(selected.layers)
    var page = document.selectedPage
    return toArray(page && page.layers)
  }
  var pages = pagesInScope(document, form)
  var roots = []
  var index
  for (index = 0; index < pages.length; index++) {
    var layers = toArray(pages[index] && pages[index].layers)
    var layerIndex
    for (layerIndex = 0; layerIndex < layers.length; layerIndex++) roots.push(layers[layerIndex])
  }
  return roots
}

// 整个文档返回全部页面，指定页面只返回那一页。
function pagesInScope(document, form) {
  var pages = toArray(document.pages)
  if (form.pageScope === 'document') return pages
  var index
  for (index = 0; index < pages.length; index++) {
    if (pages[index] && String(pages[index].id) === String(form.pageId)) return [pages[index]]
  }
  return []
}

// 父子都被选中时，子图层不算根图层。
function outermost(layers) {
  var selected = toArray(layers)
  var selectedIds = {}
  var index
  for (index = 0; index < selected.length; index++) {
    if (selected[index] && selected[index].id) selectedIds[selected[index].id] = true
  }
  var roots = []
  for (index = 0; index < selected.length; index++) {
    var layer = selected[index]
    if (!layer) continue
    if (hasSelectedAncestor(layer, selectedIds)) continue
    roots.push(layer)
  }
  return roots
}

// 往父级走，看有没有另一个被选中的图层。
function hasSelectedAncestor(layer, selectedIds) {
  var parent = layer.parent
  var guard = 0
  while (parent && parent.type !== 'Page' && parent.type !== 'Document' && guard < 1000) {
    if (parent.id && selectedIds[parent.id]) return true
    parent = parent.parent
    guard++
  }
  return false
}

// 按范围展开图层。组件实例只保留它自己，不改里面的子图层。
function collectTargets(roots, includeChildren) {
  var targets = []
  var seenIds = {}
  var seenObjects = []

  function visit(layer) {
    if (!layer || layer.type === 'Page' || layer.type === 'Document') return
    if (layer.id) {
      if (seenIds[layer.id]) return
      seenIds[layer.id] = true
    } else if (seenObjects.indexOf(layer) !== -1) {
      return
    } else {
      seenObjects.push(layer)
    }
    targets.push(layer)
    if (!includeChildren) return
    var children = childLayers(layer)
    var index
    for (index = 0; index < children.length; index++) visit(children[index])
  }

  var rootIndex
  for (rootIndex = 0; rootIndex < roots.length; rootIndex++) visit(roots[rootIndex])
  return targets
}

// 组件实例的内部图层跟母版走，这里不往下收集。
function childLayers(layer) {
  if (!layer || layer.type === 'SymbolInstance') return []
  return toArray(layer.layers)
}

// 把 Sketch 的图层列表抄成普通数组，避免边改边变。
function toArray(collection) {
  if (!collection) return []
  var count = parseInt(collection.length, 10)
  if (isNaN(count) || count < 0) return []
  var list = []
  var index
  for (index = 0; index < count; index++) {
    if (collection[index] != null) list.push(collection[index])
  }
  return list
}

// 列出正则命中的图层。名称没变也留下，否则 (.*) 配 $1 时表格会一直是空的。
function planRenames(layers, regex, replacement) {
  var changes = []
  var index
  for (index = 0; index < layers.length; index++) {
    var layer = layers[index]
    if (!layer) continue
    var current = layerName(layer)
    regex.lastIndex = 0
    var matched = false
    try { matched = regex.test(current) } catch (error) { matched = false }
    regex.lastIndex = 0
    if (!matched) continue
    var next = current
    try { next = current.replace(regex, replacement) } catch (error) { next = current }
    regex.lastIndex = 0
    changes.push({ layer: layer, from: current, to: next })
  }
  return changes
}

// 真正要写回文档的那些：替换结果和原名不同。
function editsOnly(changes) {
  var edits = []
  var index
  for (index = 0; index < changes.length; index++) {
    if (changes[index].from !== changes[index].to) edits.push(changes[index])
  }
  return edits
}

// 图层名统一成字符串。接口一般已经是字符串。
function layerName(layer) {
  var name = layer.name
  if (name == null) return ''
  if (typeof name === 'string') return name
  return jsString(name)
}

// 编译用户输入的正则。默认替换每一处，忽略大小写是可选项。
function compileRegex(pattern, ignoreCase) {
  return new RegExp(pattern, ignoreCase ? 'gi' : 'g')
}

// 预览和提示里用的范围说明。
function describeScope(form, rootCount, targetCount) {
  var where = '本页'
  if (form.pageScope === 'document') where = '整个文档'
  else if (form.pageScope === 'page') where = form.pageName ? ('页面「' + form.pageName + '」') : '选定页面'
  var mode = form.includeChildren ? '包含子图层' : '仅根图层'
  return where + '，' + mode + '：根图层 ' + rootCount + ' 个，扫描 ' + targetCount + ' 个'
}

// 列表里把换行收成一行，并截断过长的名字。
function clip(text, max) {
  var value = String(text).replace(/[\r\n]+/g, ' ')
  if (value.length <= max) return value
  return value.substring(0, max - 1) + '…'
}

// 放进同一个撤销分组，用户按一次撤销就能全部还原。
function applyRenames(context, changes) {
  var undo = null
  if (context && context.document && context.document.undoManager) {
    undo = context.document.undoManager()
  }
  var grouped = false
  var failed = 0
  var index
  try {
    if (undo && undo.beginUndoGrouping) {
      undo.beginUndoGrouping()
      grouped = true
    }
    for (index = 0; index < changes.length; index++) {
      try {
        changes[index].layer.name = changes[index].to
      } catch (error) {
        failed++
      }
    }
  } finally {
    if (grouped) {
      undo.endUndoGrouping()
      if (undo.setActionName) undo.setActionName('批量重命名图层')
    }
  }
  return failed
}

// 新系统不再提供 CGRect 的 BridgeSupport，Sketch 86 因此无法创建带坐标的控件。
// 同一个文件重复加载会被忽略，所以还要把已经登记的类型改成带字段名的写法。
function ensureRects(context) {
  var controller = MOBridgeSupportController.sharedController()
  var path = rectSupportPath(context)
  if (path && NSFileManager.defaultManager().fileExistsAtPath(path)) {
    controller.loadBridgeSupportAtURL_error(NSURL.fileURLWithPath(path), null)
  }
  var names = [
    'CGPoint', 'CGSize', 'CGRect',
    'NSPoint', 'NSSize', 'NSRect',
    '_NSPoint', '_NSSize', '_NSRect'
  ]
  var index
  for (index = 0; index < names.length; index++) {
    var symbol = controller.performQueryForSymbolName(names[index])
    if (!symbol || !symbol.setType64) continue
    symbol.setType64(RECT_TYPES[names[index]])
    if (symbol.setType) symbol.setType(RECT_TYPES[names[index]])
  }
  if (!controller.performQueryForSymbolName('CGRect')) {
    throw new Error('无法登记 CGRect，输入面板创建失败。')
  }
}

// 结构定义和脚本放在同一目录。
function rectSupportPath(context) {
  var scriptPath = context && context.scriptPath ? String(context.scriptPath) : ''
  if (scriptPath.indexOf('file://') === 0) {
    scriptPath = String(NSURL.URLWithString(scriptPath).path())
  }
  var slash = scriptPath.lastIndexOf('/')
  if (slash < 0) return ''
  return scriptPath.substring(0, slash) + '/cgrect.bridgesupport'
}

// 当前打开的文档。优先用官方接口。
function currentDocument(context) {
  var sketch = require('sketch')
  var document = sketch.getSelectedDocument()
  if (document) return document
  if (context && context.document && sketch.fromNative) return sketch.fromNative(context.document)
  return null
}

// 取界面模块。集中在这里，避免每个分支都 require。
function ui() {
  return require('sketch/ui')
}
