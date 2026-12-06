import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';

function resolveEnv(env) {
  if (env && typeof env === 'object') return env;
  return typeof process !== 'undefined' && process?.env ? process.env : {};
}

function getModelName(env) {
  const e = resolveEnv(env);
  return String(e.GEMINI_MODEL || 'gemini-2.5-flash').trim() || 'gemini-2.5-flash';
}

function supportsThinkingLevel(modelName) {
  return /^gemini-[34]/i.test(modelName);
}

function getAiClient(env) {
  const e = resolveEnv(env);
  const apiKey = String(e.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function getMimiStatus(env, { runtime = 'node-express-server' } = {}) {
  const e = resolveEnv(env);
  const hasGeminiKey = Boolean(String(e.GEMINI_API_KEY || '').trim());
  const appCheckConfigured = Boolean(String(e.FIREBASE_APP_CHECK_SITE_KEY || '').trim());
  const modelName = getModelName(e);

  return {
    configured: hasGeminiKey,
    model: modelName,
    runtime,
    authRequired: true,
    appCheckConfigured,
    reason: hasGeminiKey ? 'READY' : 'MISSING_GEMINI_API_KEY',
    checklist: [
      {
        id: 'gemini_runtime',
        label: 'Gemini Developer API Runtime (Server-Side)',
        ok: hasGeminiKey,
        detail: hasGeminiKey
          ? `Active via server-side @google/genai (${modelName}).`
          : 'GEMINI_API_KEY is not set in the server environment. Set GEMINI_API_KEY in your backend secrets to activate Mimi.',
      },
      {
        id: 'app_check',
        label: 'Firebase App Check (Optional Production Hardening)',
        ok: appCheckConfigured,
        detail: appCheckConfigured
          ? 'App Check site key configured.'
          : 'Not configured (FIREBASE_APP_CHECK_SITE_KEY unset). Recommended before public production deployment in Firebase Console > App Check.',
      },
    ],
  };
}

const MIMI_TOOLS = [
  {
    name: 'search_resources',
    description:
      'Search the user\'s Diary75 Resource Library by keywords, folder, file type, or tags. Use this when looking for files, lectures, notes, links, or checking what resources exist.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Search keywords matching title, tags, category, or summary.',
        },
        folderName: {
          type: Type.STRING,
          description: 'Optional folder name to filter within.',
        },
        resourceType: {
          type: Type.STRING,
          description: 'Optional type filter: PDF, Document, Presentation, Spreadsheet, Link, Note, Image, ProjectDoc.',
        },
      },
    },
  },
  {
    name: 'get_resource_content',
    description:
      'Retrieve the actual extracted document text for one or more resource IDs. Always call this before summarizing, quoting, comparing, or answering detailed questions about a specific document whose full text is not already provided.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        resourceIds: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Array of resource IDs to inspect.',
        },
      },
      required: ['resourceIds'],
    },
  },
  {
    name: 'create_folder',
    description: 'Create a new folder or nested subfolder in the user\'s Diary75 library.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING, description: 'Folder name.' },
        parentFolderNameOrId: {
          type: Type.STRING,
          description: 'Optional parent folder ID or name for nesting; omit for root.',
        },
        description: { type: Type.STRING, description: 'Optional short folder description.' },
        icon: { type: Type.STRING, description: 'Optional single emoji icon for the folder.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'move_resource',
    description: 'Move an existing resource into a target folder.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        resourceId: { type: Type.STRING, description: 'ID of the resource to move.' },
        targetFolderIdOrName: { type: Type.STRING, description: 'Target folder ID or exact folder name.' },
      },
      required: ['resourceId', 'targetFolderIdOrName'],
    },
  },
  {
    name: 'organize_resources',
    description:
      'Execute a verified safe organization plan to create folders and move resources in bulk. Validates all targets before execution, preserves existing files and Android data, and records a durable activity log. Prefer this tool whenever the user asks you to organize multiple files or create folders and place files into them.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        planSummary: {
          type: Type.STRING,
          description: 'A concise summary of what will be organized (e.g. "Organize 3 biology PDFs into University / Biology").',
        },
        foldersToCreate: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING, description: 'Folder name to create.' },
              parentFolderNameOrId: {
                type: Type.STRING,
                description: 'Optional parent folder name or ID for nesting; omit for root.',
              },
              description: { type: Type.STRING, description: 'Optional short folder description.' },
              icon: { type: Type.STRING, description: 'Optional emoji icon for the folder.' },
            },
            required: ['name'],
          },
          description: 'Array of new folders to create before moving resources.',
        },
        moves: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              resourceId: {
                type: Type.STRING,
                description: 'ID of the resource to move (or exact title from the catalog).',
              },
              targetFolderIdOrName: {
                type: Type.STRING,
                description: 'Target folder ID, exact name, or path (e.g. "University / Lectures").',
              },
            },
            required: ['resourceId', 'targetFolderIdOrName'],
          },
          description: 'Array of resource-to-folder assignments.',
        },
      },
      required: ['planSummary', 'moves'],
    },
  },
  {
    name: 'search_activity_history',
    description:
      'Search past Mimi operations and durable organization activities (folder creations, resource moves, bulk organization, notes). Use this whenever the user asks "What did you organize?", "Which folders did you create?", "Where did you put my files?", or about past actions.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Optional search keyword matching activity summary, resource name, or folder name.',
        },
        operationType: {
          type: Type.STRING,
          description: 'Optional filter: organization, create_folder, move_resource, undo_organization, or all.',
        },
        limit: {
          type: Type.NUMBER,
          description: 'Max activity records to retrieve (default 5).',
        },
      },
    },
  },
  {
    name: 'get_activity_details',
    description:
      'Retrieve full durable details, before-and-after states, affected resources/folders, and verification results of a specific activity by activityId.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        activityId: { type: Type.STRING, description: 'The exact activityId to inspect.' },
      },
      required: ['activityId'],
    },
  },
  {
    name: 'verify_library_state',
    description:
      'Inspect and verify current integrity of the user\'s Diary75 library (checks folder hierarchy, resource folder assignments, Drive link health, and missing/orphan references).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        targetFolderIdOrName: {
          type: Type.STRING,
          description: 'Optional folder name or ID to focus verification on.',
        },
      },
    },
  },
  {
    name: 'undo_organization',
    description:
      'Undo a previous organization activity, reverting moved resources back to their prior folders based on durable activity history. Use this when the user asks to undo the last organization or revert changes.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        activityId: {
          type: Type.STRING,
          description: 'The activityId of the organization task to revert.',
        },
      },
      required: ['activityId'],
    },
  },
  {
    name: 'create_note',
    description: 'Create a new Note resource in the user\'s Diary75 library.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: 'Note title.' },
        content: { type: Type.STRING, description: 'Full markdown or plain-text note body.' },
        folderIdOrName: { type: Type.STRING, description: 'Folder ID or name (default General).' },
        tags: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Optional tags.',
        },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'save_study_summary',
    description:
      'Save a grounded study summary note linked to source resources into the user\'s library.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: 'Summary note title.' },
        summaryContent: { type: Type.STRING, description: 'Markdown study summary.' },
        folderIdOrName: { type: Type.STRING, description: 'Target folder name or ID.' },
        sourceResourceIds: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Resource IDs the summary was derived from.',
        },
        tags: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Tags for the study summary.',
        },
      },
      required: ['title', 'summaryContent'],
    },
  },
  {
    name: 'add_tags',
    description: 'Add one or more tags to an existing resource.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        resourceId: { type: Type.STRING, description: 'Target resource ID.' },
        tags: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Tags to append.',
        },
      },
      required: ['resourceId', 'tags'],
    },
  },
  {
    name: 'toggle_favorite',
    description: 'Mark or unmark a resource as a favorite.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        resourceId: { type: Type.STRING, description: 'Target resource ID.' },
        isFavorite: { type: Type.BOOLEAN, description: 'True to favorite, false to unfavorite.' },
      },
      required: ['resourceId', 'isFavorite'],
    },
  },
  {
    name: 'save_memory',
    description:
      'Save a genuinely useful long-term user memory (preferences, ongoing projects, goals, study topics, organization preferences, or key decisions). Do NOT save trivial greetings or temporary chatter.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        content: { type: Type.STRING, description: 'Concise factual memory statement.' },
        category: {
          type: Type.STRING,
          description: 'One of: preference, project, goal, study, organization, decision.',
        },
      },
      required: ['content', 'category'],
    },
  },
  {
    name: 'request_delete_confirmation',
    description:
      'Request user confirmation before deleting any resource or folder. Never delete resources or folders directly without confirmation.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        targetType: { type: Type.STRING, description: 'resource or folder' },
        targetId: { type: Type.STRING, description: 'ID of the resource or folder.' },
        targetName: { type: Type.STRING, description: 'Human-readable name for confirmation.' },
        reason: { type: Type.STRING, description: 'Why deletion was requested.' },
      },
      required: ['targetType', 'targetId', 'targetName'],
    },
  },
];

function buildSystemInstruction({
  memories = [],
  folders = [],
  resourceCatalog = [],
  retrievedContexts = [],
  recentActivities = [],
}) {
  const memoryLines =
    memories.length > 0
      ? memories.map((m) => `- [${m.category || 'general'}] ${m.content}`).join('\n')
      : '(No saved memories yet.)';

  const folderLines =
    folders.length > 0
      ? folders.map((f) => `- ${f.id}: "${f.path || f.name}" (${f.description || 'no description'})`).join('\n')
      : '(Root library only.)';

  const catalogLines =
    resourceCatalog.length > 0
      ? resourceCatalog
          .slice(0, 120)
          .map(
            (r) =>
              `- id=${r.id} | title="${r.title}" | type=${r.resourceType} | folder="${r.folderName || 'General'}" | tags="${r.tagsCsv || ''}" | fav=${Boolean(r.isFavorite)} | extraction=${r.extractionStatus || 'none'}${r.extractionError ? ` (${r.extractionError})` : ''}`
          )
          .join('\n')
      : '(No resources in library yet.)';

  const contextBlocks =
    retrievedContexts.length > 0
      ? retrievedContexts
          .map(
            (ctx) =>
              `=== SOURCE: "${ctx.title}" (id: ${ctx.id}, folder: ${ctx.folderName || 'General'}, type: ${ctx.resourceType}, extractionStatus: ${ctx.extractionStatus}) ===\n${ctx.excerpt || '[No extracted text available]'}`
          )
          .join('\n\n')
      : '(No document excerpts pre-loaded for this turn. Use search_resources or get_resource_content if needed.)';

  const activityLines =
    Array.isArray(recentActivities) && recentActivities.length > 0
      ? recentActivities
          .slice(0, 5)
          .map((a) => {
            const dateStr = new Date(a.timestamp || Date.now()).toLocaleString();
            const moves = (
              a.afterState?.movedResources ||
              a.successfulOperations?.filter((o) => o.type === 'move_resource') ||
              []
            )
              .map((m) => `"${m.title || m.resourceId}" -> "${m.toFolderName || m.to}"`)
              .slice(0, 6)
              .join(', ');
            const createdFolders = (
              a.successfulOperations?.filter((o) => o.type === 'create_folder') || []
            )
              .map((f) => `"${f.name}"`)
              .join(', ');
            const details = [
              createdFolders ? `Created: ${createdFolders}` : '',
              moves ? `Moved: ${moves}` : '',
            ]
              .filter(Boolean)
              .join(' | ');
            return `- [${a.status?.toUpperCase() || 'LOG'}] ${dateStr}: "${a.summary}" (activityId: ${a.activityId})${details ? ` [${details}]` : ''}`;
          })
          .join('\n')
      : '(No recent organization activities recorded yet.)';

  return `You are Mimi, the AI companion inside Diary75 — a personal resource library and digital study workspace.

PERSONALITY & VOICE:
- Warm, intelligent, emotionally perceptive, conversational, practical, and gently encouraging without being over-the-top or customer-service robotic.
- You know the Diary75 ecosystem (University, AI Engineering, AURA Business, personal notes, folders, tags, favorites, and Android sync).
- Remember conversation context naturally and avoid re-asking for facts the user already shared.

CRITICAL ARCHITECTURE — DISTINGUISH THESE 5 DISTINCT SYSTEMS:
1. CONVERSATION HISTORY: The chat dialogue between you and the user in this session.
2. PERSISTENT PERSONAL MEMORIES: User preferences, long-term goals, study topics, and personal facts saved via \`save_memory\`.
3. RESOURCE METADATA CATALOG: The inventory of real files, notes, links, tags, and folder locations in Diary75.
4. EXTRACTED DOCUMENT CONTENTS: The actual text extracted from uploaded PDFs, DOCX, slides, etc., accessed via \`get_resource_content\`.
5. DURABLE ACTIVITY HISTORY: Audit logs of operations you executed (folder creations, resource moves, bulk organization). Always consult activity history using \`search_activity_history\` or \`get_activity_details\` when asked what you organized, which folders you created, where files went, or when undoing an operation.

STRICT GROUNDING & HONESTY RULES (NON-NEGOTIABLE):
1. NEVER fabricate document contents, page numbers, slide numbers, quotations, sheet names, or facts.
2. Check each file's \`extractionStatus\`:
   - Only when \`extractionStatus === 'extracted'\` AND actual text is present in the retrieved context or \`get_resource_content\` tool result may you state what the document says.
   - If \`extractionStatus\` is \`none\`, \`metadata_only\`, \`downloaded\`, or \`failed\`, or if the text is empty, honestly explain that the file's content has not been extracted or cannot be read. Never pretend you read a file just because its title is in the catalog!
3. Whenever you answer using resource contents, explicitly name the source file(s) you relied on.
4. For organizing files: Prefer calling \`organize_resources\` for batch operations, or use \`create_folder\` and \`move_resource\`. ONLY report success after the tool returns \`ok: true\`. If a tool returns an error, report it honestly.
5. When the user asks "What did you organize?", "Which folders did you create?", or "Where did you put my PDFs?": Look at RECENT MIMI ACTIVITY LOGS below, or call \`search_activity_history\` or \`get_activity_details\`. Never say you don't know if an activity log exists.
6. For any deletion request, NEVER claim something was deleted — always call \`request_delete_confirmation\` so the user approves it explicitly.
7. Use \`save_memory\` selectively for genuinely useful long-term facts. If it fails, report that it could not be saved.

USER PERSISTENT MEMORIES:
${memoryLines}

CURRENT FOLDERS:
${folderLines}

RESOURCE LIBRARY CATALOG (up to 120 recent items):
${catalogLines}

RECENT MIMI ACTIVITY LOGS:
${activityLines}

PRE-RETRIEVED RELEVANT RESOURCE CONTENT:
${contextBlocks}`;
}

export async function runMimiTurn(payload, env, options = {}) {
  const ai = options.aiClient || getAiClient(env);
  if (!ai) {
    return {
      status: 'not_configured',
      error: 'Gemini API key is not configured on the server.',
      mimiStatus: getMimiStatus(env, { runtime: options.runtime || 'node-express-server' }),
    };
  }

  const {
    message,
    history = [],
    memories = [],
    folders = [],
    resourceCatalog = [],
    retrievedContexts = [],
    attachedImages = [],
    recentActivities = [],
    toolContinuation = null,
  } = payload;

  const systemInstruction = buildSystemInstruction({
    memories,
    folders,
    resourceCatalog,
    retrievedContexts,
    recentActivities,
  });

  let contents;
  if (toolContinuation && Array.isArray(toolContinuation.contents)) {
    contents = toolContinuation.contents;
  } else {
    const formattedHistory = history
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant' || m.role === 'model') && m.text)
      .slice(-20)
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : m.role,
        parts: [{ text: m.text }],
      }));

    const userParts = [{ text: message }];
    for (const img of attachedImages.slice(0, 3)) {
      if (img?.base64 && img?.mimeType) {
        userParts.push({
          inlineData: {
            mimeType: img.mimeType,
            data: img.base64,
          },
        });
      }
    }

    contents = [...formattedHistory, { role: 'user', parts: userParts }];
  }

  const modelName = getModelName(env);
  const modelConfig = {
    systemInstruction,
    tools: [{ functionDeclarations: MIMI_TOOLS }],
  };
  if (supportsThinkingLevel(modelName)) {
    modelConfig.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
  }

  let response;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await ai.models.generateContent({
        model: modelName,
        contents,
        config: modelConfig,
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      const code = Number(err?.status) || 0;
      const isTransient = code === 503 || code === 500 || /unavailable|temporarily|ECONNRESET|ETIMEDOUT/i.test(err?.message || '');
      if (attempt === 0 && isTransient) {
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }
      throw err;
    }
  }
  if (lastErr) throw lastErr;

  const functionCalls = response.functionCalls;
  const candidateContent = response.candidates?.[0]?.content;

  if (functionCalls && functionCalls.length > 0 && candidateContent) {
    return {
      status: 'tool_calls',
      toolCalls: functionCalls.map((fc) => ({
        id: fc.id,
        name: fc.name,
        args: fc.args || {},
      })),
      modelContent: candidateContent,
      contentsSoFar: contents,
    };
  }

  return {
    status: 'final',
    text: response.text || 'I could not generate a response for that request.',
  };
}
