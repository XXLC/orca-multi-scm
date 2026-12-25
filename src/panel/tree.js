/**
 * Pure UI helpers for Multi SCM panel (tree building, formatting, icons).
 */

const SVG_NS = 'http://www.w3.org/2000/svg'

export function cleanJsonInput(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

export function pluginRequest(name, input, options) {
  const cleaned = cleanJsonInput(input)
  if (options !== undefined) {
    return orca.plugin.request(name, cleaned, options)
  }
  if (cleaned !== undefined) {
    return orca.plugin.request(name, cleaned)
  }
  return orca.plugin.request(name)
}

export function splitFilePath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx === -1) {
    return { name: normalized, dir: '' }
  }
  return {
    name: normalized.slice(idx + 1),
    dir: normalized.slice(0, idx)
  }
}

export function buildFileTree(files) {
  const root = { name: '', path: '', folders: new Map(), files: [] }

  for (const file of files) {
    const parts = String(file.path || '').replace(/\\/g, '/').split('/').filter(Boolean)
    if (parts.length <= 1) {
      root.files.push({ ...file, displayName: parts[0] || file.path })
      continue
    }
    let current = root
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      const nextPath = current.path ? `${current.path}/${seg}` : seg
      let child = current.folders.get(seg)
      if (!child) {
        child = { name: seg, path: nextPath, folders: new Map(), files: [] }
        current.folders.set(seg, child)
      }
      current = child
    }
    current.files.push({ ...file, displayName: parts[parts.length - 1] })
  }

  function compactNode(node) {
    const folders = Array.from(node.folders.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(compactNode)

    const sortedFiles = [...node.files].sort((a, b) => a.displayName.localeCompare(b.displayName))

    // Compact single-child directory chains like src/panel/components
    if (node.name && sortedFiles.length === 0 && folders.length === 1) {
      const only = folders[0]
      return {
        name: `${node.name}/${only.name}`,
        path: only.path,
        folders: only.folders,
        files: only.files
      }
    }

    return {
      name: node.name,
      path: node.path,
      folders,
      files: sortedFiles
    }
  }

  return compactNode(root)
}

export function providerLabel(provider) {
  switch (provider) {
    case 'gitlab':
      return 'GitLab'
    case 'github':
      return 'GitHub'
    case 'bitbucket':
      return 'Bitbucket'
    case 'azure':
      return 'Azure'
    default:
      return 'Git'
  }
}

export function repoStateLabel(state) {
  switch (state) {
    case 'merging':
      return 'Merging'
    case 'rebasing':
      return 'Rebasing'
    case 'cherry-picking':
      return 'Cherry-pick'
    case 'reverting':
      return 'Reverting'
    default:
      return ''
  }
}

export function filterRepos(repos, { query, onlyChanged, providerFilter, showCleanRepos, needsReviewRepoIds }) {
  const q = (query || '').trim().toLowerCase()
  return repos.filter((repo) => {
    if (providerFilter === 'needs-review') {
      if (!needsReviewRepoIds || !needsReviewRepoIds.has(repo.id)) return false
    } else {
      if (onlyChanged && repo.totalChanges === 0) return false
      if (!onlyChanged && !showCleanRepos && repo.totalChanges === 0 && !q) return false
    }

    if (providerFilter && providerFilter !== 'all' && providerFilter !== 'needs-review') {
      const providers = new Set([repo.primaryProvider, ...(repo.remotes || []).map((r) => r.provider)])
      if (providerFilter === 'git') {
        if (providers.has('gitlab') || providers.has('github')) return false
      } else if (!providers.has(providerFilter)) {
        return false
      }
    }

    if (!q) return true
    if ((repo.name || '').toLowerCase().includes(q)) return true
    if ((repo.relativePath || '').toLowerCase().includes(q)) return true
    if ((repo.branch || '').toLowerCase().includes(q)) return true
    const allFiles = [
      ...(repo.conflicts || []),
      ...(repo.staged || []),
      ...(repo.unstaged || []),
      ...(repo.untracked || [])
    ]
    return allFiles.some((f) => (f.path || '').toLowerCase().includes(q))
  })
}

export function filterBranches(branches, query) {
  const q = (query || '').trim().toLowerCase()
  if (!q) return branches
  return branches.filter((b) => {
    if (b.name && b.name.toLowerCase().includes(q)) return true
    if (b.shortName && b.shortName.toLowerCase().includes(q)) return true
    if (b.remoteName && b.remoteName.toLowerCase().includes(q)) return true
    if (b.commitHash && b.commitHash.toLowerCase().includes(q)) return true
    if (b.commitSubject && b.commitSubject.toLowerCase().includes(q)) return true
    return false
  })
}

const SVG_ICON_SHAPES = {
  refresh: [
    ['path', { d: 'M21 12a9 9 0 1 1-2.64-6.36L21 8' }],
    ['path', { d: 'M21 3v5h-5' }]
  ],
  fetch: [
    ['path', { d: 'M12 3v12' }],
    ['path', { d: 'm7 10 5 5 5-5' }],
    ['path', { d: 'M5 20h14' }]
  ],
  pull: [
    ['path', { d: 'M12 4v13' }],
    ['path', { d: 'm7 12 5 5 5-5' }]
  ],
  push: [
    ['path', { d: 'M12 20V7' }],
    ['path', { d: 'm7 12 5-5 5 5' }]
  ],
  sync: [
    ['path', { d: 'M3 12a9 9 0 0 1 15-6.7L21 8' }],
    ['path', { d: 'M21 3v5h-5' }],
    ['path', { d: 'M21 12a9 9 0 0 1-15 6.7L3 16' }],
    ['path', { d: 'M8 16H3v5' }]
  ],
  plus: [
    ['path', { d: 'M12 5v14' }],
    ['path', { d: 'M5 12h14' }]
  ],
  minus: [['path', { d: 'M5 12h14' }]],
  undo: [
    ['path', { d: 'M9 14 4 9l5-5' }],
    ['path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' }]
  ],
  file: [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['path', { d: 'M14 2v6h6' }]
  ],
  folder: [
    ['path', { d: 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z' }]
  ],
  branch: [
    ['line', { x1: '6', y1: '3', x2: '6', y2: '15' }],
    ['circle', { cx: '18', cy: '6', r: '3' }],
    ['circle', { cx: '6', cy: '18', r: '3' }],
    ['path', { d: 'M18 9a9 9 0 0 1-9 9' }]
  ],
  external: [
    ['path', { d: 'M15 3h6v6' }],
    ['path', { d: 'M10 14 21 3' }],
    ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }]
  ],
  chevronDown: [['path', { d: 'm6 9 6 6 6-6' }]],
  chevronRight: [['path', { d: 'm9 18 6-6-6-6' }]],
  chevronLeft: [['path', { d: 'm15 18-6-6 6-6' }]],
  lock: [
    ['rect', { x: '3', y: '11', width: '18', height: '11', rx: '2' }],
    ['path', { d: 'M7 11V7a5 5 0 0 1 10 0v4' }]
  ],
  pr: [
    ['circle', { cx: '18', cy: '18', r: '3' }],
    ['circle', { cx: '6', cy: '6', r: '3' }],
    ['path', { d: 'M13 6h3a2 2 0 0 1 2 2v7' }],
    ['line', { x1: '6', y1: '9', x2: '6', y2: '21' }]
  ],
  check: [['polyline', { points: '20 6 9 17 4 12' }]],
  copy: [
    ['rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }]
  ],
  wrap: [
    ['line', { x1: '3', y1: '6', x2: '21', y2: '6' }],
    ['path', { d: 'M3 12h15a3 3 0 1 1 0 6h-4' }],
    ['polyline', { points: '16 16 14 18 16 20' }],
    ['line', { x1: '3', y1: '18', x2: '10', y2: '18' }]
  ],
  tree: [
    ['path', { d: 'M3 5h6' }],
    ['path', { d: 'M3 12h4' }],
    ['path', { d: 'M3 19h4' }],
    ['path', { d: 'M11 12h10' }],
    ['path', { d: 'M11 19h10' }],
    ['path', { d: 'M13 5h8' }]
  ],
  list: [
    ['path', { d: 'M8 6h13' }],
    ['path', { d: 'M8 12h13' }],
    ['path', { d: 'M8 18h13' }],
    ['path', { d: 'M3 6h.01' }],
    ['path', { d: 'M3 12h.01' }],
    ['path', { d: 'M3 18h.01' }]
  ],
  filter: [['polygon', { points: '22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3' }]],
  pin: [
    ['path', { d: 'M12 17v5' }],
    ['path', { d: 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z' }]
  ],
  close: [
    ['path', { d: 'M18 6 6 18' }],
    ['path', { d: 'm6 6 12 12' }]
  ],
  diff: [
    ['path', { d: 'M12 3v18' }],
    ['path', { d: 'M5 8h4' }],
    ['path', { d: 'M7 6v4' }],
    ['path', { d: 'M15 16h4' }]
  ],
  trash: [
    ['path', { d: 'M3 6h18' }],
    ['path', { d: 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6' }],
    ['path', { d: 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2' }]
  ],
  sparkle: [
    ['path', { d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z' }],
    ['path', { d: 'M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z' }]
  ],
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' }]
  ]
}

export function createSvgIconNode(name) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const shapes = SVG_ICON_SHAPES[name] || SVG_ICON_SHAPES.file
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, v)
    }
    svg.appendChild(node)
  }
  return svg
}

export function setIconContent(target, name) {
  target.replaceChildren(createSvgIconNode(name))
}
