export const STARTER_FOLDER_TEMPLATES = [
  {
    name: 'University',
    icon: '🎓',
    description: 'Coursework, lectures, exams, and research',
    children: [
      { name: 'Lectures', icon: '📖', description: 'Lecture slides and class notes' },
      { name: 'Assignments', icon: '📝', description: 'Homework and project deliverables' },
      { name: 'Exams', icon: '🎯', description: 'Past papers and exam prep' },
      { name: 'Research', icon: '🔬', description: 'Papers and literature reviews' },
      { name: 'Statistics', icon: '📊', description: 'Probability and statistical inference' },
      { name: 'Computer Science', icon: '💻', description: 'Algorithms, systems, and CS notes' },
    ],
  },
  {
    name: 'AI Engineering',
    icon: '🤖',
    description: 'ML systems, RAG, and model engineering',
    children: [
      { name: 'Python', icon: '🐍', description: 'Python utilities and notebooks' },
      { name: 'Mathematics', icon: '📐', description: 'Linear algebra, calculus, optimization' },
      { name: 'Machine Learning', icon: '🧠', description: 'Classical ML and evaluation' },
      { name: 'Deep Learning', icon: '✨', description: 'Transformers and neural architectures' },
      { name: 'NLP', icon: '💬', description: 'Embeddings, retrieval, and LLMs' },
      { name: 'Projects', icon: '🛠️', description: 'Applied AI builds' },
    ],
  },
  { name: 'Personal', icon: '🎀', description: 'Personal diary docs and life admin', children: [] },
  { name: 'Books', icon: '📚', description: 'Reading library and book notes', children: [] },
  { name: 'Projects', icon: '🚀', description: 'Side projects and builds', children: [] },
  { name: 'Career', icon: '💼', description: 'CVs, portfolios, and opportunities', children: [] },
  { name: 'Inspiration', icon: '🌟', description: 'Design references and ideas', children: [] },
  { name: 'Important Documents', icon: '🔐', description: 'IDs, certificates, and official files', children: [] },
];

export const FOLDER_ICON_CHOICES = [
  '📁', '🎓', '🤖', '💼', '📚', '📝', '🔬', '📊', '💻', '🧠', '✨', '🎀', '🌟', '🚀', '🔐', '🎵', '🎨', '📌',
];

export function createDefaultBaseFolders() {
  const now = Date.now();
  return [
    {
      id: 'folder_general',
      name: 'General',
      parentId: null,
      icon: '📁',
      description: 'Default workspace collection',
      createdAt: now,
      updatedAt: now,
    },
  ];
}

export function ensureFolderIntegrity(rawFolders, resources = []) {
  const map = new Map();
  const list = Array.isArray(rawFolders) && rawFolders.length > 0 ? rawFolders : createDefaultBaseFolders();

  for (const f of list) {
    if (!f || !f.id || !f.name) continue;
    map.set(f.id, {
      ...f,
      id: String(f.id),
      name: String(f.name).trim(),
      parentId: f.parentId || null,
      icon: f.icon || '📁',
      description: f.description || '',
      driveFolderId: f.driveFolderId || '',
      createdAt: Number(f.createdAt) || Date.now(),
      updatedAt: Number(f.updatedAt) || Number(f.createdAt) || Date.now(),
    });
  }

  if (!map.has('folder_general')) {
    map.set('folder_general', createDefaultBaseFolders()[0]);
  }

  // Ensure any Android-created folderName on resources has a corresponding folder node (without duplicating)
  for (const r of resources) {
    const fName = (r.folderName || '').trim();
    if (!fName) continue;
    const byId = r.folderId && map.has(r.folderId);
    const byName = Array.from(map.values()).find(
      (f) => f.name.toLowerCase() === fName.toLowerCase()
    );
    if (!byId && !byName) {
      const id = 'folder_' + fName.toLowerCase().replace(/[^a-z0-9]+/g, '_');
      if (!map.has(id)) {
        map.set(id, {
          id,
          name: fName,
          parentId: null,
          icon: '📁',
          description: 'Synced from Diary75 library',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
    }
  }

  // Prevent orphan cycles
  for (const f of map.values()) {
    if (f.parentId && (!map.has(f.parentId) || f.parentId === f.id)) {
      f.parentId = null;
    }
  }

  return Array.from(map.values());
}

export function getFolderPath(folders, folderId) {
  const map = new Map(folders.map((f) => [f.id, f]));
  const chain = [];
  const visited = new Set();
  let cur = map.get(folderId);
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentId ? map.get(cur.parentId) : null;
  }
  return chain;
}

export function getFolderPathString(folders, folderId) {
  return getFolderPath(folders, folderId)
    .map((f) => f.name)
    .join(' / ');
}

export function getDescendantFolderIds(folders, rootFolderId) {
  const result = new Set([rootFolderId]);
  let added = true;
  while (added) {
    added = false;
    for (const f of folders) {
      if (f.parentId && result.has(f.parentId) && !result.has(f.id)) {
        result.add(f.id);
        added = true;
      }
    }
  }
  return result;
}

export function isDescendantOrSelf(folders, candidateParentId, folderId) {
  if (!candidateParentId) return false;
  const descendants = getDescendantFolderIds(folders, folderId);
  return descendants.has(candidateParentId);
}

export function stripFolderEmoji(str = '') {
  return String(str || '')
    .replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function findFolderByNameOrId(folders, nameOrId, contextParentId = null) {
  if (!nameOrId || !Array.isArray(folders)) return null;
  const raw = String(nameOrId).trim();
  if (!raw) return null;

  // 1. Direct ID match
  const exactId = folders.find((f) => f && f.id === raw);
  if (exactId) return exactId;

  // 2. Hierarchical path match: e.g. "University / Lectures" or "University > Lectures"
  const pathDelimMatch = raw.match(/[\/›>→]|->/);
  if (pathDelimMatch) {
    const parts = raw
      .split(/[\/›>→]|->/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 1) {
      let currentParentId = contextParentId || null;
      let matched = null;
      for (let i = 0; i < parts.length; i++) {
        const seg = parts[i];
        matched = folders.find(
          (f) =>
            f &&
            (currentParentId === null || f.parentId === currentParentId) &&
            (f.name.toLowerCase() === seg.toLowerCase() ||
              stripFolderEmoji(f.name).toLowerCase() === stripFolderEmoji(seg).toLowerCase())
        );
        if (!matched && i === 0 && currentParentId !== null) {
          matched = folders.find(
            (f) =>
              f &&
              f.parentId === null &&
              (f.name.toLowerCase() === seg.toLowerCase() ||
                stripFolderEmoji(f.name).toLowerCase() === stripFolderEmoji(seg).toLowerCase())
          );
        }
        if (!matched) break;
        currentParentId = matched.id;
      }
      if (matched) return matched;
    }
  }

  const lower = raw.toLowerCase();
  const cleanLower = stripFolderEmoji(raw).toLowerCase();

  // 3. If contextParentId is specified, search child folders of that parent first
  if (contextParentId) {
    const childMatch = folders.find(
      (f) =>
        f &&
        f.parentId === contextParentId &&
        (f.name.toLowerCase() === lower ||
          stripFolderEmoji(f.name).toLowerCase() === cleanLower)
    );
    if (childMatch) return childMatch;
  }

  // 4. Case-insensitive exact name match
  const exactName = folders.find((f) => f && f.name.toLowerCase() === lower);
  if (exactName) return exactName;

  // 5. Emoji-stripped match
  if (cleanLower) {
    const cleanMatch = folders.find(
      (f) => f && stripFolderEmoji(f.name).toLowerCase() === cleanLower
    );
    if (cleanMatch) return cleanMatch;
  }

  return null;
}

export function applyStarterTemplates(existingFolders, selectedRootNames = null) {
  const folders = [...existingFolders];
  const now = Date.now();
  let createdCount = 0;

  const findExisting = (name, parentId) =>
    folders.find(
      (f) => f.name.toLowerCase() === name.toLowerCase() && (f.parentId || null) === (parentId || null)
    );

  for (const tpl of STARTER_FOLDER_TEMPLATES) {
    if (selectedRootNames && !selectedRootNames.includes(tpl.name)) continue;

    let parent = findExisting(tpl.name, null);
    if (!parent) {
      parent = {
        id: 'folder_' + tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, '_') + '_' + (now + createdCount),
        name: tpl.name,
        parentId: null,
        icon: tpl.icon || '📁',
        description: tpl.description || '',
        createdAt: now + createdCount,
        updatedAt: now + createdCount,
      };
      folders.push(parent);
      createdCount++;
    }

    for (const child of tpl.children || []) {
      const existingChild = findExisting(child.name, parent.id);
      if (!existingChild) {
        folders.push({
          id: 'folder_' + child.name.toLowerCase().replace(/[^a-z0-9]+/g, '_') + '_' + (now + createdCount),
          name: child.name,
          parentId: parent.id,
          icon: child.icon || '📁',
          description: child.description || '',
          createdAt: now + createdCount,
          updatedAt: now + createdCount,
        });
        createdCount++;
      }
    }
  }

  return { folders, createdCount };
}
