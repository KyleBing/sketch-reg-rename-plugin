// 用正则批量修改图层名称。范围可以是根图层，或连同子图层。
// 原名和替换结果直接列在面板右侧的表格里。
// 菜单：插件 → 批量重命名图层 → 批量重命名图层…
// 快捷键：control option R

var PREFS_KEY = 'cn.kylebing.batch-rename-layers.prefs'
var BUTTON_APPLY = 1000
var BUTTON_SWITCH = 3
var STATE_ON = 1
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

  var prefs = loadPrefs()
  while (true) {
    var input = showDialog(document, prefs)
    if (!input) return

    prefs = {
      pattern: input.pattern,
      replacement: input.replacement,
      ignoreCase: input.ignoreCase,
      includeChildren: input.includeChildren
    }
    savePrefs(prefs)

    if (!input.pattern) {
      ui().alert('批量重命名图层', '请输入正则表达式。')
      continue
    }

    var regex
    try {
      regex = compileRegex(input.pattern, input.ignoreCase)
    } catch (error) {
      var reason = error && error.message ? String(error.message) : String(error)
      ui().alert('正则无效', reason)
      continue
    }

    var roots = rootsFor(document)
    var targets = collectTargets(roots, input.includeChildren)
    var changes = planRenames(targets, regex, input.replacement)
    var scopeText = describeScope(input.includeChildren, roots.length, targets.length)

    if (!changes.length) {
      ui().alert('没有匹配', scopeText + '\n\n没有图层名称匹配该正则。')
      continue
    }

    var failed = applyRenames(context, changes)
    var done = changes.length - failed
    if (failed > 0) {
      ui().message('已修改 ' + done + ' 个图层，' + failed + ' 个未能修改')
    } else {
      ui().message('已修改 ' + done + ' 个图层')
    }
    return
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
  return prefs
}

// 把面板里的选项记到插件设置。
function savePrefs(prefs) {
  var Settings = require('sketch/settings')
  Settings.setSettingForKey(PREFS_KEY, {
    pattern: prefs.pattern,
    replacement: prefs.replacement,
    ignoreCase: !!prefs.ignoreCase,
    includeChildren: !!prefs.includeChildren
  })
}

// 第一次打开时的空表单。
function defaultPrefs() {
  return {
    pattern: '',
    replacement: '',
    ignoreCase: false,
    includeChildren: false
  }
}

// 左侧填正则，右侧直接列出匹配和替换结果。取消时返回 null。
function showDialog(document, prefs) {
  var alert = NSAlert.alloc().init()
  alert.setMessageText('批量重命名图层')
  alert.setInformativeText(
    selectionHint(document) +
      '\n右侧表格左边是原名，右边是替换后的名称。捕获组用 $1、$2，字面量 $ 写成 $$。不要加两端的斜杠。'
  )
  alert.addButtonWithTitle('替换')
  alert.addButtonWithTitle('取消')

  var formWidth = 320
  var listWidth = 340
  var height = 248
  var width = formWidth + 16 + listWidth
  var view = NSView.alloc().initWithFrame(NSMakeRect(0, 0, width, height))
  var patternField = makeField(prefs.pattern, NSMakeRect(64, 210, formWidth - 64, 24))
  var replaceField = makeField(prefs.replacement, NSMakeRect(64, 170, formWidth - 64, 24))
  var ignoreCase = makeCheckbox('忽略大小写', NSMakeRect(0, 128, formWidth, 24), prefs.ignoreCase)
  var scope = NSPopUpButton.alloc().initWithFrame(NSMakeRect(64, 90, formWidth - 64, 26))
  var resultList = makeResultTable(formWidth + 16, 0, listWidth, height)

  patternField.setPlaceholderString('Rectangle (\\d+)')
  replaceField.setPlaceholderString('矩形 $1')
  scope.setFont(NSFont.systemFontOfSize(13))
  scope.addItemWithTitle('仅根图层')
  scope.addItemWithTitle('包含子图层')
  scope.selectItemAtIndex(prefs.includeChildren ? 1 : 0)

  view.addSubview(makeLabel('正则', NSMakeRect(0, 213, 56, 18)))
  view.addSubview(patternField)
  view.addSubview(makeLabel('替换为', NSMakeRect(0, 173, 56, 18)))
  view.addSubview(replaceField)
  view.addSubview(ignoreCase)
  view.addSubview(makeLabel('范围', NSMakeRect(0, 94, 56, 18)))
  view.addSubview(scope)
  view.addSubview(makeHelp(
    '包含子图层会改内部所有图层，组件实例只改实例名。',
    NSMakeRect(0, 8, formWidth, 68)
  ))
  view.addSubview(resultList.view)
  alert.setAccessoryView(view)

  var input = {
    patternField: patternField,
    replaceField: replaceField,
    ignoreCase: ignoreCase,
    scope: scope
  }
  var lastKey = null
  var refreshList = function () {
    var form = readForm(input)
    var key = form.pattern + '\n' + form.replacement + '\n' + (form.ignoreCase ? 1 : 0) + '\n' + (form.includeChildren ? 1 : 0)
    if (key === lastKey) return
    lastKey = key
    showMatches(resultList, document, form)
  }
  refreshList()
  // 窗口真正弹出后滚动位置才会生效，所以第一次计时再把表头滚回顶部。
  var pinned = false
  var timer = startListTimer(function () {
    try {
      refreshList()
      if (!pinned && resultList.pinTop) {
        resultList.pinTop()
        pinned = true
      }
    } catch (error) {}
  })

  var window = alert.window()
  if (window && window.setInitialFirstResponder) {
    window.setInitialFirstResponder(patternField)
  }

  var response = readInt(alert.runModal())
  if (timer && timer.invalidate) timer.invalidate()
  if (response !== BUTTON_APPLY) return null

  var form = readForm(input)
  return {
    pattern: form.pattern,
    replacement: form.replacement,
    ignoreCase: form.ignoreCase,
    includeChildren: form.includeChildren
  }
}

// 读出当前表单。正在输入时用字段编辑器里的文字，否则 stringValue 还是旧的。
function readForm(input) {
  return {
    pattern: controlString(input.patternField),
    replacement: controlString(input.replaceField),
    ignoreCase: readInt(input.ignoreCase.state()) === STATE_ON,
    includeChildren: readInt(input.scope.indexOfSelectedItem()) === 1
  }
}

// 优先取正在编辑的内容。
function controlString(control) {
  try {
    var editor = control.currentEditor()
    if (editor && editor.string) return jsString(editor.string())
  } catch (error) {}
  return jsString(control.stringValue())
}

// 模态对话框期间默认计时器不会触发，所以挂到 common modes。
function startListTimer(refresh) {
  try {
    var className = 'BatchRenameTicker' + String(NSUUID.UUID().UUIDString()).split('-').join('')
    var description = MOClassDescription.allocateDescriptionForClassWithName_superclass(className, NSObject)
    if (!description) return null
    var added = description.addInstanceMethodWithSelector_function(
      NSSelectorFromString('tick:'),
      function () { refresh() }
    )
    if (!added) return null
    var klass = description.registerClass()
    if (!klass) return null
    var target = klass.alloc().init()
    var timer = NSTimer.timerWithTimeInterval_target_selector_userInfo_repeats(
      0.25,
      target,
      NSSelectorFromString('tick:'),
      null,
      true
    )
    NSRunLoop.currentRunLoop().addTimer_forMode(timer, 'NSRunLoopCommonModes')
    return timer
  } catch (error) {
    return null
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
  var statusHeight = 44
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
  var regex
  try {
    regex = compileRegex(form.pattern, form.ignoreCase)
  } catch (error) {
    var reason = error && error.message ? String(error.message) : String(error)
    return { message: '正则无效\n\n' + reason }
  }
  var roots = rootsFor(document)
  var targets = collectTargets(roots, form.includeChildren)
  var changes = planRenames(targets, regex, form.replacement)
  var header = describeScope(form.includeChildren, roots.length, targets.length)
  if (!changes.length) return { message: header + '\n\n没有图层名称匹配该正则。' }
  return { header: header + '\n将修改 ' + changes.length + ' 个', changes: changes }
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

// 说明这次会从选区开始，还是从当前页面的顶层开始。
function selectionHint(document) {
  var selected = document.selectedLayers
  var count = selected ? readInt(selected.length) : 0
  if (count > 0) {
    return '当前选中 ' + count + ' 个图层。同时选中父子图层时，只从最外层开始。'
  }
  return '未选中图层，将从当前页面的顶层图层开始。'
}

// 有选中时，根图层是选区里最外层的那些；否则是当前页面的顶层图层。
function rootsFor(document) {
  var selected = document.selectedLayers
  var selectedCount = selected ? readInt(selected.length) : 0
  if (selectedCount > 0) return outermost(selected.layers)
  var page = document.selectedPage
  return toArray(page && page.layers)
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

// 只算出名称差异，先不写回文档。全局正则会复用，所以每次重置 lastIndex。
function planRenames(layers, regex, replacement) {
  var changes = []
  var index
  for (index = 0; index < layers.length; index++) {
    var layer = layers[index]
    if (!layer) continue
    var current = layerName(layer)
    regex.lastIndex = 0
    var next = current.replace(regex, replacement)
    regex.lastIndex = 0
    if (next !== current) {
      changes.push({ layer: layer, from: current, to: next })
    }
  }
  return changes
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
function describeScope(includeChildren, rootCount, targetCount) {
  var mode = includeChildren ? '包含子图层' : '仅根图层'
  return mode + '：根图层 ' + rootCount + ' 个，扫描 ' + targetCount + ' 个'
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
