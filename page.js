/**
 * Functions in this module are serialized with `Function.prototype.toString()` and evaluated
 * inside the Blockbench renderer (Chromium) over the DevTools protocol. They must be
 * self-contained: no imports, no references to module scope, only Blockbench page globals
 * (Project, Format, Formats, Outliner, Cube, Texture, Codecs, BarItems, Undo, Canvas, Blockbench).
 * Every function returns plain JSON-safe data.
 */

/** Close every visible Blockbench modal dialog (confirm/alert/input) by clicking its accept/close button. */
export function pageDismissDialogs() {
  return (async () => {
    let closed = 0
    for (let i = 0; i < 8; i++) {
      const dialog = Array.from(document.querySelectorAll('.dialog')).find(d => d.offsetParent !== null)
      if (!dialog) break
      const buttons = Array.from(dialog.querySelectorAll('.dialog_buttons button, button'))
      if (!buttons.length) break
      const button = buttons.find(b => /确定|确认|关闭|取消|OK|Close|Cancel|Yes/i.test((b.innerText || '').trim())) || buttons[0]
      button.click()
      closed++
      await new Promise(resolve => setTimeout(resolve, 120))
    }
    const remaining = Array.from(document.querySelectorAll('.dialog')).filter(d => d.offsetParent !== null).length
    return { closed, remaining }
  })()
}

/** Full control-relevant snapshot of the Blockbench window and the open project. */
export function pageStatus() {
  const result = {
    app: {
      version: typeof Blockbench !== 'undefined' ? Blockbench.version : null,
      platform: typeof Blockbench !== 'undefined' ? Blockbench.platform : null,
      startupSuccessful: typeof Blockbench !== 'undefined' ? !!Blockbench.setup_successful : false,
      screen: typeof window !== 'undefined' ? { width: window.innerWidth, height: window.innerHeight } : null,
    },
    project: null,
    elements: [],
    groups: [],
    textures: [],
    selected: [],
    dialogsOpen: 0,
  }
  try {
    result.dialogsOpen = Array.from(document.querySelectorAll('.dialog')).filter(d => d.offsetParent !== null).length
  } catch (error) {}
  let projectOpen = false
  try {
    projectOpen = !!Project && typeof Project === 'object' && !!(Project.uuid || Project.format)
  } catch (error) {}
  if (!projectOpen) return result

  const textures = Project.textures || []
  const textureName = uuid => {
    if (!uuid) return null
    const found = textures.find(texture => texture.uuid === uuid)
    return found ? found.name : null
  }
  const vector = value => (Array.isArray(value) ? value.map(Number) : null)

  result.project = {
    name: Project.name || '',
    format: typeof Format !== 'undefined' && Format ? Format.id : null,
    formatName: typeof Format !== 'undefined' && Format ? Format.name : null,
    saved: !!Project.saved,
    textureWidth: Project.texture_width,
    textureHeight: Project.texture_height,
    boxUV: !!Project.box_uv,
    elementCount: (Project.elements || []).length,
    groupCount: (Project.groups || []).length,
    textureCount: textures.length,
    savePath: Project.save_path || '',
    javaBlockVersion: Project.java_block_version || null,
  }
  result.elements = (Project.elements || []).map(element => ({
    name: element.name,
    type: element.type,
    from: vector(element.from),
    to: vector(element.to),
    origin: vector(element.origin),
    rotation: vector(element.rotation),
    visible: element.visibility !== false,
    faces: element.faces
      ? Object.fromEntries(Object.entries(element.faces).map(([face, data]) => [face, textureName(data.texture)]))
      : null,
  }))
  result.groups = (Project.groups || []).map(group => ({
    name: group.name,
    children: (group.children || []).map(child => child.name),
  }))
  result.textures = textures.map(texture => ({
    name: texture.name,
    uuid: texture.uuid,
    width: Number(texture.width) || (texture.canvas ? texture.canvas.width : 0),
    height: Number(texture.height) || (texture.canvas ? texture.canvas.height : 0),
    path: texture.path || '',
  }))
  result.selected = (Project.selected_elements || []).map(element => element.name)
  return result
}

/** Start a new project in the requested Blockbench format. */
export function pageNewProject(opts) {
  return (async () => {
    const source = opts || {}
    const formats = typeof Formats !== 'undefined' ? Formats : {}
    const formatId = String(source.format || 'java_block')
    const format = formats[formatId]
    if (!format) {
      throw new Error('Unknown Blockbench format "' + formatId + '". Known formats: ' + Object.keys(formats).sort().join(', '))
    }
    try {
      if (Project && typeof Project === 'object' && Project.saved === false) Project.saved = true
    } catch (error) {}
    const created = await newProject(format)
    if (created === false) throw new Error('Blockbench refused to create a new project (a modal dialog may be blocking it)')
    if (source.name) Project.name = String(source.name)
    if (source.textureWidth) Project.texture_width = Math.max(1, Math.round(Number(source.textureWidth)))
    if (source.textureHeight) Project.texture_height = Math.max(1, Math.round(Number(source.textureHeight)))
    Canvas.updateAll()
    return {
      format: Format.id,
      formatName: Format.name,
      name: Project.name || '',
      textureWidth: Project.texture_width,
      textureHeight: Project.texture_height,
      elements: (Project.elements || []).map(element => element.name),
    }
  })()
}

/** Add a cube element to the open project. */
export function pageAddCube(opts) {
  const source = opts || {}
  const project = Project
  if (!project || typeof project !== 'object' || !project.uuid) {
    throw new Error('No Blockbench project is open. Call blockbench_new_project first.')
  }
  const vector = (value, fallback) => {
    if (!Array.isArray(value) || value.length !== 3) return fallback
    return value.map(Number)
  }
  let parent = 'root'
  if (source.parent) {
    const group = (project.groups || []).find(candidate => candidate.name === source.parent)
    if (!group) {
      throw new Error('No group named "' + source.parent + '". Groups: ' + ((project.groups || []).map(group => group.name).join(', ') || '(none)'))
    }
    parent = group
  }
  let texture = null
  if (source.texture) {
    texture = (project.textures || []).find(candidate => candidate.name === source.texture || candidate.uuid === source.texture)
    if (!texture) {
      throw new Error('No texture named "' + source.texture + '". Textures: ' + ((project.textures || []).map(candidate => candidate.name).join(', ') || '(none)'))
    }
  }
  let undo = null
  try {
    undo = typeof globalThis.Undo === 'object' && globalThis.Undo && typeof globalThis.Undo.initEdit === 'function' ? globalThis.Undo.initEdit({ elements: [], outliner: true, selection: true }) : null
    const cube = new Cube({
      name: source.name || 'cube',
      from: vector(source.from, [0, 0, 0]),
      to: vector(source.to, [4, 4, 4]),
      origin: vector(source.origin, [0, 0, 0]),
      rotation: vector(source.rotation, [0, 0, 0]),
    }).init()
    if (typeof source.color === 'number') cube.color = source.color
    cube.addTo(parent)
    if (texture) {
      const faces = Array.isArray(source.faces) && source.faces.length ? source.faces : Object.keys(cube.faces || {})
      for (const face of faces) {
        if (cube.faces && cube.faces[face]) cube.faces[face].texture = texture.uuid
      }
    }
    if (source.select !== false && typeof cube.select === 'function') cube.select()
    if (undo && typeof globalThis.Undo === 'object' && typeof globalThis.Undo.finishEdit === 'function') globalThis.Undo.finishEdit('Add cube ' + cube.name)
    undo = null
    Canvas.updateAll()
    project.saved = false
    return {
      name: cube.name,
      type: cube.type,
      from: cube.from.map(Number),
      to: cube.to.map(Number),
      origin: cube.origin ? cube.origin.map(Number) : null,
      rotation: cube.rotation ? cube.rotation.map(Number) : null,
      parent: typeof cube.parent === 'string' ? cube.parent : (cube.parent && cube.parent.name) || null,
      texture: texture ? texture.name : null,
      elements: (project.elements || []).map(element => element.name),
    }
  } catch (error) {
    try {
      if (undo && typeof globalThis.Undo === 'object' && typeof globalThis.Undo.cancelEdit === 'function') globalThis.Undo.cancelEdit()
    } catch (inner) {}
    throw error
  }
}

/** Rename, transform or re-texture an existing element. */
export function pageEditElement(opts) {
  const source = opts || {}
  const project = Project
  if (!project || typeof project !== 'object' || !project.uuid) {
    throw new Error('No Blockbench project is open. Call blockbench_new_project first.')
  }
  if (!source.name) throw new Error('edit_element requires the current element name')
  const element = (project.elements || []).find(candidate => candidate.name === source.name || candidate.uuid === source.name)
  if (!element) {
    throw new Error('No element named "' + source.name + '". Elements: ' + ((project.elements || []).map(candidate => candidate.name).join(', ') || '(none)'))
  }
  let undo = null
  try {
    undo = typeof globalThis.Undo === 'object' && globalThis.Undo && typeof globalThis.Undo.initEdit === 'function' ? globalThis.Undo.initEdit({ elements: [element], outliner: true, selection: true }) : null
    if (source.newName) {
      element.name = String(source.newName)
      if (typeof element.sanitizeName === 'function') element.sanitizeName()
    }
    for (const key of ['from', 'to', 'origin', 'rotation']) {
      if (Array.isArray(source[key]) && source[key].length === 3) {
        if (!element[key]) element[key] = [0, 0, 0]
        for (let index = 0; index < 3; index++) element[key][index] = Number(source[key][index])
      }
    }
    if (typeof source.inflate === 'number') element.inflate = source.inflate
    if (typeof source.color === 'number') element.color = source.color
    if (typeof source.visibility === 'boolean') element.visibility = source.visibility
    if (typeof source.locked === 'boolean') element.locked = source.locked
    let appliedTexture = null
    if (source.texture) {
      const texture = (project.textures || []).find(candidate => candidate.name === source.texture || candidate.uuid === source.texture)
      if (!texture) {
        throw new Error('No texture named "' + source.texture + '". Textures: ' + ((project.textures || []).map(candidate => candidate.name).join(', ') || '(none)'))
      }
      const faces = Array.isArray(source.faces) && source.faces.length ? source.faces : Object.keys(element.faces || {})
      for (const face of faces) {
        if (element.faces && element.faces[face]) element.faces[face].texture = texture.uuid
      }
      appliedTexture = texture.name
    }
    if (undo && typeof globalThis.Undo === 'object' && typeof globalThis.Undo.finishEdit === 'function') globalThis.Undo.finishEdit('Edit element ' + element.name)
    undo = null
    Canvas.updateAll()
    project.saved = false
    return {
      name: element.name,
      type: element.type,
      from: element.from ? element.from.map(Number) : null,
      to: element.to ? element.to.map(Number) : null,
      origin: element.origin ? element.origin.map(Number) : null,
      rotation: element.rotation ? element.rotation.map(Number) : null,
      texture: appliedTexture,
      elements: (project.elements || []).map(candidate => candidate.name),
    }
  } catch (error) {
    try {
      if (undo && typeof globalThis.Undo === 'object' && typeof globalThis.Undo.cancelEdit === 'function') globalThis.Undo.cancelEdit()
    } catch (inner) {}
    throw error
  }
}

/** Delete elements by name (or uuid). */
export function pageDeleteElements(opts) {
  const source = opts || {}
  const project = Project
  if (!project || typeof project !== 'object' || !project.uuid) {
    throw new Error('No Blockbench project is open. Call blockbench_new_project first.')
  }
  const names = Array.isArray(source.names) ? source.names.map(String) : source.name ? [String(source.name)] : []
  if (!names.length) throw new Error('delete_element requires names')
  const targets = (project.elements || []).filter(element => names.includes(element.name) || names.includes(element.uuid))
  if (!targets.length) {
    throw new Error('No elements matched [' + names.join(', ') + ']. Elements: ' + ((project.elements || []).map(element => element.name).join(', ') || '(none)'))
  }
  let undo = null
  try {
    undo = typeof globalThis.Undo === 'object' && globalThis.Undo && typeof globalThis.Undo.initEdit === 'function' ? globalThis.Undo.initEdit({ elements: targets, outliner: true, selection: true }) : null
    for (const element of targets) {
      try {
        if (typeof element.unselect === 'function') element.unselect()
      } catch (error) {}
      element.remove()
    }
    if (undo && typeof globalThis.Undo === 'object' && typeof globalThis.Undo.finishEdit === 'function') globalThis.Undo.finishEdit('Delete elements')
    undo = null
    Canvas.updateAll()
    project.saved = false
    return {
      removed: targets.map(element => element.name),
      elements: (project.elements || []).map(element => element.name),
    }
  } catch (error) {
    try {
      if (undo && typeof globalThis.Undo === 'object' && typeof globalThis.Undo.cancelEdit === 'function') globalThis.Undo.cancelEdit()
    } catch (inner) {}
    throw error
  }
}

/** Create, list, apply or delete textures. */
export function pageTexture(opts) {
  return (async () => {
    const source = opts || {}
    const project = Project
    if (!project || typeof project !== 'object' || !project.uuid) {
      throw new Error('No Blockbench project is open. Call blockbench_new_project first.')
    }
    const action = String(source.action || 'list')
    const list = () => (project.textures || []).map(texture => ({
      name: texture.name,
      uuid: texture.uuid,
      width: Number(texture.width) || (texture.canvas ? texture.canvas.width : 0),
      height: Number(texture.height) || (texture.canvas ? texture.canvas.height : 0),
      path: texture.path || '',
    }))
    const findTexture = () => {
      const found = (project.textures || []).find(candidate => candidate.name === source.name || candidate.uuid === source.name)
      if (!found) {
        throw new Error('No texture named "' + source.name + '". Textures: ' + ((project.textures || []).map(candidate => candidate.name).join(', ') || '(none)'))
      }
      return found
    }
    if (action === 'list') return { textures: list() }
    if (action === 'create') {
      const name = String(source.name || 'texture')
      if ((project.textures || []).some(candidate => candidate.name === name)) {
        throw new Error('A texture named "' + name + '" already exists')
      }
      const texture = new Texture({ name, path: String(source.fileName || name + '.png'), folder: '' })
      if (source.dataUrl) {
        await texture.fromDataURL(String(source.dataUrl))
      } else if (source.color) {
        const width = Math.max(1, Math.round(Number(source.width) || Number(project.texture_width) || 16))
        const height = Math.max(1, Math.round(Number(source.height) || Number(project.texture_height) || 16))
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const context = canvas.getContext('2d')
        context.fillStyle = String(source.color)
        context.fillRect(0, 0, width, height)
        await texture.fromDataURL(canvas.toDataURL('image/png'))
      } else {
        throw new Error('texture create needs an image (path or dataUrl) or a solid color')
      }
      texture.add()
      Canvas.updateAll()
      project.saved = false
      return { created: name, textures: list() }
    }
    if (action === 'apply') {
      const texture = findTexture()
      const element = (project.elements || []).find(candidate => candidate.name === source.element || candidate.uuid === source.element)
      if (!element) {
        throw new Error('No element named "' + source.element + '". Elements: ' + ((project.elements || []).map(candidate => candidate.name).join(', ') || '(none)'))
      }
      const faces = Array.isArray(source.faces) && source.faces.length ? source.faces : Object.keys(element.faces || {})
      for (const face of faces) {
        if (element.faces && element.faces[face]) element.faces[face].texture = texture.uuid
      }
      Canvas.updateAll()
      project.saved = false
      return { applied: { texture: texture.name, element: element.name, faces } }
    }
    if (action === 'delete') {
      const texture = findTexture()
      if (typeof texture.remove === 'function') texture.remove()
      Canvas.updateAll()
      project.saved = false
      return { removed: texture.name, textures: list() }
    }
    throw new Error('Unknown texture action "' + action + '". Use create, list, apply or delete.')
  })()
}

/** Set the project texture resolution. */
export function pageSetResolution(opts) {
  const source = opts || {}
  const project = Project
  if (!project || typeof project !== 'object' || !project.uuid) {
    throw new Error('No Blockbench project is open. Call blockbench_new_project first.')
  }
  const width = Math.max(1, Math.round(Number(source.width)))
  const height = Math.max(1, Math.round(Number(source.height)))
  if (!width || !height) throw new Error('set_resolution requires numeric width and height')
  project.texture_width = width
  project.texture_height = height
  Canvas.updateAll()
  project.saved = false
  return { textureWidth: project.texture_width, textureHeight: project.texture_height }
}

/** Compile the current project to its .bbmodel JSON text. */
export function pageCompileProject() {
  return (async () => {
    const project = Project
    if (!project || typeof project !== 'object' || !project.uuid) {
      throw new Error('No Blockbench project is open. Call blockbench_new_project first.')
    }
    const content = await Codecs.project.compile({ raw: false })
    return {
      content: typeof content === 'string' ? content : JSON.stringify(content),
      name: project.name || '',
      format: typeof Format !== 'undefined' && Format ? Format.id : null,
    }
  })()
}

/** Compile the project through one of Blockbench's export codecs. */
export function pageExportCodec(opts) {
  return (async () => {
    const source = opts || {}
    const project = Project
    if (!project || typeof project !== 'object' || !project.uuid) {
      throw new Error('No Blockbench project is open. Call blockbench_new_project first.')
    }
    const codecId = String(source.codec || 'java_block')
    const codec = Codecs[codecId]
    if (!codec) throw new Error('Unknown codec "' + codecId + '". Available codecs: ' + Object.keys(Codecs).sort().join(', '))
    if (typeof codec.compile !== 'function') throw new Error('Codec "' + codecId + '" cannot compile a project')
    const compiled = await codec.compile(source.options && typeof source.options === 'object' ? source.options : {})
    return {
      codec: codec.id || codecId,
      extension: codec.extension || 'json',
      content: typeof compiled === 'string' ? compiled : JSON.stringify(compiled, null, '\t'),
      name: project.name || '',
    }
  })()
}

/** Parse a .bbmodel document into a fresh project in the Blockbench window. */
export function pageImportProject(opts) {
  return (async () => {
    const source = opts || {}
    let data
    try {
      data = JSON.parse(String(source.content || ''))
    } catch (error) {
      throw new Error('The model file is not valid JSON: ' + error.message)
    }
    const metaFormat = data && data.meta && typeof data.meta.model_format === 'string' ? data.meta.model_format : null
    const formats = typeof Formats !== 'undefined' ? Formats : {}
    const formatId = metaFormat && formats[metaFormat] ? metaFormat : 'free'
    try {
      if (Project && typeof Project === 'object' && Project.saved === false) Project.saved = true
    } catch (error) {}
    await newProject(formats[formatId])
    await Codecs.project.parse(data, String(source.path || 'imported.bbmodel'))
    Canvas.updateAll()
    return {
      replaced: true,
      name: Project.name || '',
      format: typeof Format !== 'undefined' && Format ? Format.id : null,
      elements: (Project.elements || []).map(element => element.name),
      textures: (Project.textures || []).map(texture => texture.name),
    }
  })()
}

/** Mark the project saved on disk, optionally recording its save path. */
export function pageMarkSaved(opts) {
  const source = opts || {}
  const project = Project
  if (!project || typeof project !== 'object' || !project.uuid) {
    throw new Error('No Blockbench project is open. Call blockbench_new_project first.')
  }
  if (source.path) project.save_path = String(source.path)
  project.saved = true
  return { saved: true, savePath: project.save_path || '' }
}

/** Trigger a Blockbench toolbar/menu action by id. */
export function pageAction(opts) {
  const source = opts || {}
  const id = String(source.id || '')
  const item = typeof BarItems !== 'undefined' ? BarItems[id] : undefined
  if (!item) {
    const matches = Object.keys(BarItems || {}).filter(candidate => id && candidate.includes(id.toLowerCase())).slice(0, 20)
    throw new Error('Unknown Blockbench action "' + id + '". Close matches: ' + (matches.join(', ') || '(none)'))
  }
  const trigger = typeof item.trigger === 'function' ? item.trigger.bind(item) : typeof item.click === 'function' ? item.click.bind(item) : null
  if (!trigger) throw new Error('Blockbench action "' + id + '" has no trigger')
  trigger()
  return { triggered: id, name: item.name || null }
}

/** Mark the project saved so quitting cannot raise a save prompt. */
export function pagePrepareClose() {
  try {
    if (Project && typeof Project === 'object' && Project.saved === false) Project.saved = true
  } catch (error) {}
  return { prepared: true }
}
