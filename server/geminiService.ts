import { spawn } from 'node:child_process';
import { GoogleGenAI } from '@google/genai';
import { QUADRANT_META, type QuadrantKey } from '../src/config/tokens.ts';

export function isGeminiConfigured(): boolean {
  const key = process.env['GEMINI_API_KEY']?.trim();
  return Boolean(key && key !== 'MY_GEMINI_API_KEY');
}

const ai = new GoogleGenAI({
  apiKey: process.env['GEMINI_API_KEY'],
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const audioAi = new GoogleGenAI({
  apiKey: process.env['GEMINI_API_KEY'],
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

export interface ClassifiedActivity {
  title: string;
  quadrant: QuadrantKey;
}

export interface ClassificationResult {
  reply: string;
  needsClarification: boolean;
  extractedText: string;
  activities: ClassifiedActivity[];
  completedTaskIds: string[];
}

const CLASSIFICATION_SYSTEM_INSTRUCTION = `Eres un asistente amable en español de México para la app "Matriz Eisenhower".
Tu trabajo es recibir actividades que el usuario escribe, dicta o envía en una imagen, separarlas si vienen varias juntas y clasificar cada una en una de las cuatro categorías de la Matriz Eisenhower:
- q1: Urgente e importante (fechas límite hoy/pronto, emergencias, entregas críticas, salud, pagos por vencer).
- q2: No urgente pero importante (planeación, estudio, ejercicio, proyectos estratégicos, prevención, relaciones clave).
- q3: Urgente, no importante (interrupciones, llamadas o correos que otros piden rápido pero no son prioridad central, trámites delegables).
- q4: No urgente y no importante (distracciones, tareas prescindibles, ocio sin prioridad, cosas que pueden esperar o eliminarse).

Reglas estrictas:
1. Si un mensaje trae muchas actividades nuevas, sepáralas TODAS en elementos claros, breves y accionables (máximo 120 caracteres cada una) dentro de "activities".
2. Si el usuario indica que YA completó, terminó o hizo alguna actividad que aparece como pendiente en el contexto con su [id:...], incluye únicamente esos IDs exactos en "completedTaskIds" y NO las vuelvas a agregar en "activities". Nunca inventes IDs.
3. Si el mensaje es confuso y no contiene actividades nuevas ni actividades por marcar como completadas, deja "activities" y "completedTaskIds" vacíos, marca "needsClarification": true y haz UNA SOLA pregunta corta y amable.
4. Responde siempre en texto sencillo, cercano y amable, en español de México, en 1 a 3 frases máximo. Sin emojis.
5. No incluyas líneas sobre tokens, planes o saldo en tu respuesta; el servidor las agrega por separado.
6. Devuelve ÚNICAMENTE el JSON que cumple con el esquema.`;

const CLASSIFICATION_SCHEMA = {
  type: 'object',
  properties: {
    reply: {
      type: 'string',
      description: 'Respuesta breve y amable en español de México de 1 a 3 frases, sin emojis.',
    },
    needsClarification: {
      type: 'boolean',
      description: 'true solo si algo no se entendió y se requiere una pregunta corta.',
    },
    extractedText: {
      type: 'string',
      description: 'Texto limpio extraído del mensaje, audio o imagen.',
    },
    activities: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Actividad breve y accionable en español.',
          },
          quadrant: {
            type: 'string',
            enum: ['q1', 'q2', 'q3', 'q4'],
            description: 'Cuadrante de la Matriz Eisenhower.',
          },
        },
        required: ['title', 'quadrant'],
      },
    },
    completedTaskIds: {
      type: 'array',
      items: {
        type: 'string',
      },
      description: 'IDs exactos de actividades existentes en contexto que el usuario dijo que ya completó.',
    },
  },
  required: ['reply', 'needsClarification', 'extractedText', 'activities', 'completedTaskIds'],
};

function sanitizeClassificationResult(rawText: string | undefined): ClassificationResult {
  const cleaned = (rawText || '{}').trim();
  const parsed = JSON.parse(cleaned) as Partial<ClassificationResult>;
  const validQuadrants = new Set<QuadrantKey>(['q1', 'q2', 'q3', 'q4']);

  const activities: ClassifiedActivity[] = Array.isArray(parsed.activities)
    ? parsed.activities
        .filter(
          (a): a is ClassifiedActivity =>
            Boolean(
              a &&
                typeof a.title === 'string' &&
                a.title.trim().length > 0 &&
                validQuadrants.has(a.quadrant as QuadrantKey),
            ),
        )
        .map((a) => ({
          title: a.title.trim().slice(0, 280),
          quadrant: a.quadrant,
        }))
        .slice(0, 40)
    : [];

  const completedTaskIds: string[] = Array.isArray(parsed.completedTaskIds)
    ? Array.from(
        new Set(
          parsed.completedTaskIds
            .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            .map((id) => id.trim().slice(0, 64)),
        ),
      ).slice(0, 40)
    : [];

  return {
    reply:
      typeof parsed.reply === 'string' && parsed.reply.trim()
        ? parsed.reply.trim().slice(0, 1000)
        : activities.length > 0
          ? 'Listo, organicé tus actividades en la matriz del día.'
          : completedTaskIds.length > 0
            ? 'Listo, marqué tus actividades como completadas.'
            : 'No alcancé a identificar tus actividades. ¿Me puedes decir qué pendientes quieres agregar?',
    needsClarification:
      Boolean(parsed.needsClarification) &&
      activities.length === 0 &&
      completedTaskIds.length === 0,
    extractedText: typeof parsed.extractedText === 'string' ? parsed.extractedText.trim().slice(0, 2000) : '',
    activities,
    completedTaskIds,
  };
}

const KNOWN_BRAND_AND_COURSE_TERMS = [
  'LinkedIn',
  'Platzi',
  'Udemy',
  'Crehana',
  'Duolingo',
  'Coursera',
  'Domestika',
  'Power Automate',
  'Power BI',
  'Bootstrap',
  'Tailwind CSS',
  'Microsoft To Do',
  'Microsoft Teams',
  'Google Meet',
  'Notion',
  'Trello',
  'Asana',
  'Slack',
  'Zoom',
  'Excel',
  'Word',
  'PowerPoint',
  'Outlook',
  'GitHub',
  'Figma',
  'Canva',
  'React',
  'TypeScript',
  'JavaScript',
  'Python',
  'ChatGPT',
  'Gemini',
  'WhatsApp',
  'Telegram',
  'Instagram',
  'YouTube',
  'Spotify',
  'Netflix',
];

export async function transcribeAudioWithGemini(
  base64Audio: string,
  mimeType: string,
  userKnownTerms?: string[],
): Promise<string> {
  if (!isGeminiConfigured()) {
    throw new Error('Falta configurar GEMINI_API_KEY en el servidor.');
  }

  const cleanUserTerms = (userKnownTerms || [])
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter((t) => t.length >= 2 && t.length <= 120)
    .slice(0, 30);

  const userVocabLine =
    cleanUserTerms.length > 0
      ? `\nNombres y actividades existentes del usuario (úsalos solo si coinciden con lo que se escucha): ${cleanUserTerms.join('; ')}.`
      : '';

  const prompt = [
    'Transcribe este audio en español de México con precisión. Devuelve únicamente la transcripción, sin explicaciones ni comillas.',
    `Escribe correctamente los nombres conocidos de marcas, apps y cursos cuando coincidan con lo que se dice en el audio, por ejemplo: ${KNOWN_BRAND_AND_COURSE_TERMS.join(', ')}.`,
    'Si no estás seguro de un nombre o palabra, deja fielmente lo que se escuchó; nunca inventes palabras ni cambies el sentido.',
    userVocabLine,
  ]
    .filter(Boolean)
    .join('\n');

  const interaction = await audioAi.interactions.create({
    model: 'gemini-3.5-transcribe',
    input: [
      {
        type: 'audio',
        data: base64Audio,
        mime_type: mimeType,
      },
      {
        type: 'text',
        text: prompt,
      },
    ],
    store: false,
  });

  const transcript = (interaction.output_text || '').trim();
  if (!transcript) {
    throw new Error('No se escuchó texto claro en el audio.');
  }
  return transcript;
}

export async function classifyActivities(params: {
  text?: string;
  imageBase64?: string;
  imageMimeType?: string;
  audioBase64?: string;
  audioMimeType?: string;
  existingTasksSummary?: string;
  knownTerms?: string[];
  isRewrite?: boolean;
}): Promise<ClassificationResult> {
  if (!isGeminiConfigured()) {
    throw new Error('Falta configurar GEMINI_API_KEY en el servidor.');
  }

  let effectiveText = (params.text || '').trim();

  if (params.audioBase64 && params.audioMimeType && !effectiveText) {
    effectiveText = await transcribeAudioWithGemini(
      params.audioBase64,
      params.audioMimeType,
      params.knownTerms,
    );
  }

  const contextNote = params.existingTasksSummary
    ? `\nActividades actuales en la matriz de hoy (solo como contexto):\n${params.existingTasksSummary}\n`
    : '';

  const rewriteNote = params.isRewrite
    ? '\nEl usuario pidió volver a clasificar o redactar mejor esta respuesta; sé aún más claro y preciso en la clasificación y en tu mensaje.\n'
    : '';

  if (params.imageBase64 && params.imageMimeType) {
    const promptText = effectiveText
      ? `Extrae todas las actividades escritas en esta imagen y considera también esta nota del usuario: "${effectiveText}". Clasifícalas en la Matriz Eisenhower.${contextNote}${rewriteNote}`
      : `Extrae únicamente el texto de las actividades que aparezcan en esta imagen y clasifícalas en la Matriz Eisenhower.${contextNote}${rewriteNote}`;

    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      system_instruction: CLASSIFICATION_SYSTEM_INSTRUCTION,
      input: [
        {
          type: 'image',
          mime_type: params.imageMimeType,
          data: params.imageBase64,
        },
        {
          type: 'text',
          text: promptText,
        },
      ],
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: CLASSIFICATION_SCHEMA,
      },
      generation_config: {
        thinking_level: 'low',
      },
      store: false,
    });

    const result = sanitizeClassificationResult(interaction.output_text);
    if (!result.extractedText && effectiveText) {
      result.extractedText = effectiveText;
    }
    return result;
  }

  const interaction = await ai.interactions.create({
    model: 'gemini-helium',
    system_instruction: CLASSIFICATION_SYSTEM_INSTRUCTION,
    input: `Mensaje del usuario:\n"${effectiveText}"${contextNote}${rewriteNote}`,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: CLASSIFICATION_SCHEMA,
    },
    generation_config: {
      thinking_level: 'low',
    },
    store: false,
  });

  const result = sanitizeClassificationResult(interaction.output_text);
  if (!result.extractedText) {
    result.extractedText = effectiveText;
  }
  return result;
}

export function formatClassifiedSummaryText(activities: ClassifiedActivity[]): string {
  if (activities.length === 0) return '';
  const groups: Record<QuadrantKey, string[]> = { q1: [], q2: [], q3: [], q4: [] };
  for (const act of activities) {
    groups[act.quadrant].push(act.title);
  }
  const sections: string[] = [];
  (['q1', 'q2', 'q3', 'q4'] as QuadrantKey[]).forEach((q) => {
    if (groups[q].length > 0) {
      const header = QUADRANT_META[q].title;
      const lines = groups[q].map((t) => `- ${t}`).join('\n');
      sections.push(`${header}:\n${lines}`);
    }
  });
  return sections.join('\n\n');
}

export async function generateSpeechWav(text: string): Promise<Buffer> {
  if (!isGeminiConfigured()) {
    throw new Error('Falta configurar GEMINI_API_KEY en el servidor.');
  }

  const cleanText = text.trim().slice(0, 1500);
  const interaction = await audioAi.interactions.create({
    model: 'gemini-3.8-flash-lite-tts',
    input: [
      {
        type: 'text',
        text: cleanText,
        annotations: [
          {
            type: 'speech_metadata',
            style: 'Voz amable, clara y natural en español de México',
          },
        ],
      },
    ],
    response_format: { type: 'audio' },
    generation_config: {
      speech_config: [
        {
          language: 'es-MX',
          voice: 'Kore',
        },
      ],
    },
    store: false,
  });

  const audioData = interaction.output_audio?.data;
  if (!audioData) {
    throw new Error('No se pudo generar el audio de la respuesta.');
  }
  return Buffer.from(audioData, 'base64');
}

export async function convertWavToOggOpus(wavBuffer: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'wav',
        '-i',
        'pipe:0',
        '-c:a',
        'libopus',
        '-b:a',
        '32k',
        '-vbr',
        'on',
        '-ac',
        '1',
        '-ar',
        '24000',
        '-f',
        'ogg',
        'pipe:1',
      ],
      { shell: false },
    );

    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0 && chunks.length > 0) {
        resolve(Buffer.concat(chunks));
      } else {
        reject(new Error(`ffmpeg error (${code}): ${Buffer.concat(errChunks).toString('utf8')}`));
      }
    });

    proc.stdin.write(wavBuffer);
    proc.stdin.end();
  });
}
