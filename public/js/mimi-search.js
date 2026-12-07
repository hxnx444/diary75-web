export function normalizeTokens(text = '') {
  if (!text) return [];
  const stopWords = new Set([
    'the', 'is', 'at', 'which', 'and', 'a', 'an', 'in', 'to', 'of', 'for', 'with', 'on', 'as', 'by', 'this', 'that', 'it', 'from', 'or', 'an', 'be', 'are', 'was', 'were', 'has', 'have', 'had', 'not', 'but', 'all', 'any', 'can', 'do', 'how', 'if', 'into', 'its', 'my', 'no', 'our', 'so', 'than', 'too', 'very', 's', 't', 're', 'will', 'you', 'your', 'about', 'pdf', 'doc', 'docx'
  ]);
  const raw = String(text).toLowerCase();
  const clean = raw.replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ');
  const tokens = clean.split(' ').map((t) => t.trim()).filter((t) => t.length > 1 && !stopWords.has(t));
  return Array.from(new Set(tokens));
}

const CONSERVATIVE_SYNONYMS = {
  calculus: ['math', 'derivative', 'integral', 'limit'],
  math: ['calculus', 'algebra', 'geometry'],
  biology: ['bio', 'cellular', 'dna', 'protein', 'atp', 'respiration'],
  bio: ['biology', 'cellular', 'dna', 'protein', 'atp'],
  physics: ['quantum', 'mechanics', 'energy', 'velocity'],
  chemistry: ['chem', 'synthesis', 'reaction', 'molecule'],
  chem: ['chemistry', 'synthesis', 'reaction'],
  exam: ['test', 'quiz', 'midterm', 'final', 'paper'],
  assignment: ['homework', 'project', 'lab', 'report', 'deliverable'],
  lecture: ['notes', 'slides', 'class', 'reading'],
};

export function expandSynonyms(tokens = []) {
  const expanded = new Set(tokens);
  for (const t of tokens) {
    if (CONSERVATIVE_SYNONYMS[t]) {
      for (const syn of CONSERVATIVE_SYNONYMS[t]) {
        expanded.add(syn);
      }
    }
  }
  return Array.from(expanded);
}

export function chunkExtractedText(text = '', chunkSize = 600, overlap = 100) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const safeChunkSize = Math.max(1, Math.floor(Number(chunkSize) || 600));
  const safeOverlap = Math.max(0, Math.min(Math.floor(Number(overlap) || 0), safeChunkSize - 1));
  const chunks = [];
  let index = 0;
  let chunkIndex = 0;
  while (index < clean.length) {
    const end = Math.min(index + safeChunkSize, clean.length);
    const chunkText = clean.slice(index, end);
    let actualEnd = end;
    if (end < clean.length) {
      const prevNewline = chunkText.lastIndexOf('\n');
      if (prevNewline > safeOverlap && prevNewline > Math.floor(safeChunkSize / 3)) {
        actualEnd = index + prevNewline;
      }
    }
    const sliceText = clean.slice(index, actualEnd).trim();
    if (sliceText) {
      chunks.push({
        chunkId: `chunk_${chunkIndex}`,
        chunkIndex,
        text: sliceText,
        startPos: index,
        endPos: actualEnd,
      });
      chunkIndex++;
    }
    if (actualEnd >= clean.length) break;
    const nextIndex = actualEnd - safeOverlap;
    index = nextIndex > index ? nextIndex : actualEnd;
  }
  return chunks;
}

export function parseTemporalQuery(query = '', nowMs = Date.now()) {
  const lower = String(query).toLowerCase();
  const d = new Date(nowMs);
  const localMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayMs = 86400000;

  if (/\blatest upload\b|\bmost recent\b|\bnewest\b/i.test(lower)) {
    return { type: 'latest' };
  }
  if (/\byesterday\b/i.test(lower)) {
    const start = localMidnight - dayMs;
    const end = localMidnight - 1;
    return { type: 'range', start, end, label: 'yesterday' };
  }
  if (/\blast week\b|\bpast week\b/i.test(lower)) {
    const start = localMidnight - 7 * dayMs;
    const end = nowMs;
    return { type: 'range', start, end, label: 'last week' };
  }
  if (/\bearlier\b|\bpast\b/i.test(lower)) {
    return { type: 'earlier' };
  }
  return null;
}

export function scoreResourceMatch(queryTokens = [], resource = {}, temporalFilter = null, nowMs = Date.now()) {
  const title = String(resource.title || resource.fileName || '').toLowerCase();
  const folder = String(resource.folderName || resource.category || '').toLowerCase();
  const tags = Array.isArray(resource.tags) ? resource.tags.map((t) => String(t).toLowerCase()) : [];
  const summary = String(resource.textSummary || resource.summaryNotes || '').toLowerCase();
  const normTokens = new Set(Array.isArray(resource.normalizedTokens) ? resource.normalizedTokens : normalizeTokens(title + ' ' + summary));

  const expandedQueryTokens = expandSynonyms(queryTokens);

  let titleMatchScore = 0;
  let phraseBonus = 0;
  let folderTagMatchScore = 0;
  let textMatchScore = 0;

  const fullQueryStr = queryTokens.join(' ');
  if (fullQueryStr && title.includes(fullQueryStr)) {
    phraseBonus += 4.0;
  }

  for (const qt of queryTokens) {
    if (title.includes(qt)) titleMatchScore += 3.0;
    if (folder.includes(qt) || tags.some((tag) => tag.includes(qt))) folderTagMatchScore += 2.0;
    if (normTokens.has(qt) || summary.includes(qt)) textMatchScore += 1.5;
  }

  for (const eqt of expandedQueryTokens) {
    if (normTokens.has(eqt) && !queryTokens.includes(eqt)) {
      textMatchScore += 0.5; // conservative synonym contribution
    }
  }

  // Recency minor tie-breaker (max 0.2)
  const ageDays = Math.max(0, (nowMs - (Number(resource.createdAt) || nowMs)) / dayMs());
  const recencyBonus = Math.max(0, 0.2 * (1 - Math.min(ageDays, 30) / 30));

  let temporalMatch = true;
  if (temporalFilter) {
    const created = Number(resource.createdAt) || 0;
    if (temporalFilter.type === 'range') {
      temporalMatch = created >= temporalFilter.start && created <= temporalFilter.end;
    }
  }
  if (!temporalMatch) {
    return { score: 0, confidence: 'low' };
  }

  const totalScore = titleMatchScore + phraseBonus + folderTagMatchScore + textMatchScore + recencyBonus;

  let confidence = 'low';
  if (totalScore >= 7.0) confidence = 'high';
  else if (totalScore >= 3.5) confidence = 'moderate';

  return { score: totalScore, confidence };
}

function dayMs() {
  return 86400000;
}
