/**
 * Task Grade Unified Question Normalization Utility
 * 
 * Provides consistent, single-source-of-truth normalization for activity question hierarchies:
 * - Single Part
 * - Multiple Parts
 * - Sections / Groups
 * - Sections with Multiple Parts
 * - Root-level Questions
 * - Firestore Map / Object Structures
 */

/**
 * Safely converts an array, object map, or single item into an Array of items.
 * Preserves object structures and filters out null/undefined elements.
 * 
 * @param {any} val 
 * @returns {Array}
 */
export const toArraySafe = (val) => {
  if (!val) return [];
  if (Array.isArray(val)) {
    return val.filter((item) => item !== null && item !== undefined);
  }
  if (typeof val === 'object') {
    // If the object itself is a single question entity (has key question properties), wrap it
    if (
      val.questionText !== undefined ||
      val.type !== undefined ||
      val.questionType !== undefined ||
      val.question_type !== undefined ||
      val.qType !== undefined ||
      val.options !== undefined ||
      val.marks !== undefined ||
      val.mark !== undefined ||
      val.fileName !== undefined ||
      val.paperFileName !== undefined ||
      val.fileUrl !== undefined ||
      val.paperFileUrl !== undefined ||
      val.imageUrl !== undefined ||
      val.attachedFiles !== undefined ||
      val.files !== undefined ||
      val.attachments !== undefined ||
      val.uploadedFiles !== undefined ||
      val.answerGuidelines !== undefined
    ) {
      return [val];
    }
    // If the object itself is a single part entity (has id/title/partTotalMarks with questions)
    if (val.title !== undefined && (val.questions !== undefined || val.partTotalMarks !== undefined)) {
      return [val];
    }
    // If the object itself is a single section entity (has name and parts/questions)
    if (val.name !== undefined && (val.parts !== undefined || val.totalMarks !== undefined)) {
      return [val];
    }
    // Otherwise treat as a key-value dictionary/map of items
    return Object.values(val).filter((item) => item !== null && item !== undefined);
  }
  return [];
};

/**
 * Normalizes a single question object to ensure all required fields, types, and attachments exist.
 * 
 * @param {object} q 
 * @param {string} fallbackId 
 * @param {number} fallbackIndex 
 * @returns {object|null}
 */
export const normalizeQuestion = (q, fallbackId = 'q_1', fallbackIndex = 0) => {
  if (!q || typeof q !== 'object') return null;

  // Stable Question ID: preserve existing or assign deterministic fallback
  const stableId = q.id || q._id || q.questionId || fallbackId;

  // Normalized question type: 'mcq' | 'written' | 'upload'
  const rawTypeCandidate = q.type || q.questionType || q.question_type || q.qType;
  const rawTypeStr = rawTypeCandidate ? String(rawTypeCandidate).toLowerCase().trim() : '';

  // Check upload variants across historical and contemporary representations
  const isUploadType =
    rawTypeStr === 'upload' ||
    rawTypeStr === 'upload_paper' ||
    rawTypeStr === 'uploadpaper' ||
    rawTypeStr === 'paper' ||
    rawTypeStr === 'file' ||
    rawTypeStr === 'upload_file' ||
    rawTypeStr === 'upload-file' ||
    rawTypeStr === 'file_upload' ||
    rawTypeStr === 'fileupload' ||
    rawTypeStr === 'document' ||
    rawTypeStr === 'attachment' ||
    rawTypeStr === 'pdf';

  // Check written variants
  const isWrittenType =
    rawTypeStr === 'written' ||
    rawTypeStr === 'text' ||
    rawTypeStr === 'descriptive' ||
    rawTypeStr === 'subjective' ||
    rawTypeStr === 'essay';

  let qType;
  if (isUploadType) {
    qType = 'upload';
  } else if (isWrittenType) {
    qType = 'written';
  } else if (!rawTypeCandidate) {
    // If no explicit type was specified:
    // If it has attachedFiles / fileUrl / paperFileUrl and NO options, safely classify as upload
    const hasUploadIndicators =
      (Array.isArray(q.attachedFiles) && q.attachedFiles.length > 0) ||
      (Array.isArray(q.files) && q.files.length > 0) ||
      (Array.isArray(q.attachments) && q.attachments.length > 0) ||
      (Array.isArray(q.uploadedFiles) && q.uploadedFiles.length > 0) ||
      !!(q.fileUrl || q.paperFileUrl || q.downloadUrl || q.paperFileName);
    const hasOptions =
      (Array.isArray(q.options) && q.options.length > 0) ||
      (Array.isArray(q.choices) && q.choices.length > 0) ||
      (Array.isArray(q.answers) && q.answers.length > 0);

    if (hasUploadIndicators && !hasOptions) {
      qType = 'upload';
    } else {
      qType = 'mcq';
    }
  } else {
    qType = 'mcq';
  }

  // Marks normalization
  let rawMarks = q.marks;
  if (rawMarks === undefined || rawMarks === null || rawMarks === '') {
    rawMarks = q.mark !== undefined && q.mark !== null && q.mark !== '' ? q.mark : null;
  }
  const numericMarks = rawMarks !== null && rawMarks !== undefined && !isNaN(Number(rawMarks))
    ? Number(rawMarks)
    : null;

  // Negative marks normalization
  let rawNeg = q.negativeMark !== undefined && q.negativeMark !== null ? q.negativeMark : q.negativeMarks;
  const numericNeg = rawNeg !== null && rawNeg !== undefined && !isNaN(Number(rawNeg))
    ? Number(rawNeg)
    : null;

  // Helper to reliably check if an attachment is an image or PDF
  const isImageAttachment = (urlOrName, explicitType) => {
    if (explicitType === 'image') return true;
    if (explicitType === 'pdf') return false;
    const str = String(urlOrName || '').toLowerCase();
    if (str.startsWith('data:image/')) return true;
    if (str.startsWith('data:application/pdf')) return false;
    return /\.(jpg|jpeg|png|webp|gif|svg)(\?|$)/i.test(str);
  };

  // Options normalization (for MCQ): Supports string arrays, object maps, object arrays, and parsed JSON
  let rawOptions = q.options ?? q.choices ?? q.answers ?? q.optionList ?? q.optionsList;
  if (typeof rawOptions === 'string') {
    try {
      const parsed = JSON.parse(rawOptions);
      if (Array.isArray(parsed) || (parsed && typeof parsed === 'object')) {
        rawOptions = parsed;
      }
    } catch {
      if (rawOptions.includes('\n')) {
        rawOptions = rawOptions.split('\n').map((s) => s.trim()).filter(Boolean);
      } else if (rawOptions.includes(',')) {
        rawOptions = rawOptions.split(',').map((s) => s.trim()).filter(Boolean);
      }
    }
  }

  let rawOptionsArray = [];
  if (Array.isArray(rawOptions)) {
    rawOptionsArray = rawOptions;
  } else if (rawOptions && typeof rawOptions === 'object') {
    const keys = Object.keys(rawOptions);
    const hasNumericKeys = keys.length > 0 && keys.every((k) => !isNaN(Number(k)));
    if (hasNumericKeys) {
      rawOptionsArray = keys.sort((a, b) => Number(a) - Number(b)).map((k) => rawOptions[k]);
    } else {
      rawOptionsArray = Object.values(rawOptions);
    }
  }

  const options = rawOptionsArray
    .filter((opt) => opt !== null && opt !== undefined)
    .map((opt, optIdx) => {
      if (typeof opt === 'string') return opt.trim();
      if (typeof opt === 'number') return String(opt);
      if (opt && typeof opt === 'object') {
        const textVal =
          opt.text ??
          opt.label ??
          opt.value ??
          opt.option ??
          opt.choice ??
          opt.content ??
          opt.title ??
          opt.name;
        if (textVal !== undefined && textVal !== null) {
          return String(textVal).trim();
        }
      }
      return `Option ${optIdx + 1}`;
    })
    .filter((opt) => opt !== '');

  // Correct options/indices normalization
  let correctIndices = [];
  if (Array.isArray(q.correctIndices)) {
    correctIndices = q.correctIndices.map((n) => Number(n)).filter((n) => !isNaN(n));
  } else if (q.correctOptionIndex !== undefined && q.correctOptionIndex !== null && !isNaN(Number(q.correctOptionIndex))) {
    correctIndices = [Number(q.correctOptionIndex)];
  } else if (Array.isArray(q.correctOptions)) {
    correctIndices = q.correctOptions.map((n) => Number(n)).filter((n) => !isNaN(n));
  } else if (q.correctOption !== undefined && q.correctOption !== null && !isNaN(Number(q.correctOption))) {
    correctIndices = [Number(q.correctOption)];
  } else if (q.correctAnswer !== undefined && q.correctAnswer !== null) {
    if (typeof q.correctAnswer === 'number') {
      correctIndices = [q.correctAnswer];
    } else if (typeof q.correctAnswer === 'string' && !isNaN(Number(q.correctAnswer))) {
      correctIndices = [Number(q.correctAnswer)];
    }
  }

  // Attached files normalization (Images / PDFs uploaded by Admin)
  const rawAttached =
    q.attachedFiles ??
    q.files ??
    q.attachments ??
    q.uploadedFiles ??
    q.questionFiles;

  let attachedFiles = toArraySafe(rawAttached).map((fItem, fIdx) => {
    if (!fItem) return null;
    if (typeof fItem === 'string') {
      const isImg = isImageAttachment(fItem);
      return {
        id: `file_${fIdx + 1}`,
        url: fItem,
        name: `Attachment ${fIdx + 1}`,
        type: isImg ? 'image' : 'pdf',
        size: null,
        sizeFormatted: ''
      };
    }
    if (typeof fItem !== 'object') return null;
    const fUrl = fItem.url || fItem.downloadUrl || fItem.fileUrl || fItem.previewUrl || '';
    const fName = fItem.name || fItem.fileName || fItem.paperFileName || 'Attached File';
    const isImg = isImageAttachment(fUrl, fItem.type) || isImageAttachment(fName);
    return {
      id: fItem.id || `file_${fIdx + 1}`,
      url: fUrl,
      name: fName,
      type: isImg ? 'image' : 'pdf',
      size: fItem.size || null,
      sizeFormatted: fItem.sizeFormatted || ''
    };
  }).filter((f) => f && f.url);

  // Fallback if legacy single file property was used
  const singleUrl =
    q.fileUrl ||
    q.imageUrl ||
    q.paperFileUrl ||
    q.url ||
    q.downloadUrl ||
    q.paperUrl;

  if (attachedFiles.length === 0 && singleUrl) {
    const singleName = q.fileName || q.paperFileName || q.name || 'Attached Document';
    const isImg = isImageAttachment(singleUrl, q.fileType) || isImageAttachment(singleName);
    attachedFiles = [{
      id: 'file_0',
      url: singleUrl,
      name: singleName,
      type: isImg ? 'image' : 'pdf',
      size: q.size || q.fileSize || null,
      sizeFormatted: q.sizeFormatted || ''
    }];
  }

  const primaryFile = attachedFiles[0] || null;

  // Auto-classify upload question if attached file exists and question has no MCQ options
  let finalQType = qType;
  if (!rawTypeCandidate && attachedFiles.length > 0 && options.length === 0) {
    finalQType = 'upload';
  } else if (isUploadType) {
    finalQType = 'upload';
  }

  return {
    ...q,
    id: String(stableId),
    index: fallbackIndex,
    type: finalQType,
    questionText: q.questionText || q.text || q.prompt || q.title || '',
    marks: numericMarks,
    negativeMark: numericNeg,
    options,
    correctIndices,
    allowMultipleChoices: !!q.allowMultipleChoices,
    enableExplanation: !!q.enableExplanation,
    explanation: q.explanation || q.answerGuidelines || q.description || '',
    answerRequired: !!q.answerRequired,
    answerGuidelines: q.answerGuidelines || q.description || q.explanation || '',
    description: q.description || q.answerGuidelines || q.explanation || '',
    attachedFiles,
    fileUrl: q.fileUrl || primaryFile?.url || '',
    fileName: q.fileName || q.paperFileName || primaryFile?.name || '',
    fileType: q.fileType || primaryFile?.type || '',
    imageUrl: q.imageUrl || (primaryFile?.type === 'image' ? primaryFile.url : ''),
    paperFileUrl: q.paperFileUrl || q.fileUrl || primaryFile?.url || '',
    paperFileName: q.paperFileName || q.fileName || primaryFile?.name || ''
  };
};

/**
 * Extracts raw questions array from any container object (part, section, or activity).
 * 
 * @param {object} container 
 * @returns {Array}
 */
export const extractRawQuestionsFromContainer = (container) => {
  if (!container || typeof container !== 'object') return [];

  if (Array.isArray(container)) {
    return container;
  }

  const raw = container.questions ??
    container.questionList ??
    container.items ??
    container.questionListObj ??
    container.questionsMap ??
    container.questionsList ??
    container.question_list ??
    container.uploadQuestions ??
    container.data;

  return toArraySafe(raw);
};

/**
 * Normalizes a Part object and its enclosed questions.
 * 
 * @param {object} rawPart 
 * @param {string} fallbackId 
 * @param {string} fallbackTitle 
 * @param {number} partIndex 
 * @param {string} secPrefix 
 * @returns {object}
 */
export const normalizePart = (rawPart, fallbackId = 'part_1', fallbackTitle = 'Part 1', partIndex = 0, secPrefix = '') => {
  const p = (rawPart && typeof rawPart === 'object') ? rawPart : {};
  const partId = p.id || fallbackId;
  const partTitle = p.title || fallbackTitle;
  const prefix = secPrefix ? `${secPrefix}_p_${partIndex + 1}` : `p_${partIndex + 1}`;

  const rawQuestions = extractRawQuestionsFromContainer(p);
  const normalizedQuestions = rawQuestions.map((q, qIdx) => {
    return normalizeQuestion(q, `${prefix}_q_${qIdx + 1}`, qIdx);
  }).filter(Boolean);

  return {
    ...p,
    id: String(partId),
    title: String(partTitle),
    partTotalMarks: p.partTotalMarks !== undefined ? p.partTotalMarks : '',
    individualStartTime: p.individualStartTime || '',
    individualEndTime: p.individualEndTime || '',
    individualStartTimeMs: p.individualStartTimeMs || null,
    individualEndTimeMs: p.individualEndTimeMs || null,
    questions: normalizedQuestions
  };
};

/**
 * Normalizes a Section object and its enclosed Parts and Questions.
 * 
 * @param {object} rawSec 
 * @param {string} fallbackId 
 * @param {string} fallbackName 
 * @param {number} sIdx 
 * @returns {object}
 */
export const normalizeSection = (rawSec, fallbackId = 'sec_1', fallbackName = 'Section 1', sIdx = 0) => {
  const sec = (rawSec && typeof rawSec === 'object') ? rawSec : {};
  const secId = sec.id || fallbackId;
  const secName = sec.name || fallbackName;
  const secPrefix = `sec_${sIdx + 1}`;

  const rawParts = toArraySafe(sec.parts);
  let normalizedParts;
  if (rawParts.length > 0) {
    normalizedParts = rawParts.map((p, pIdx) => {
      return normalizePart(p, `${secPrefix}_p_${pIdx + 1}`, `Part ${pIdx + 1}`, pIdx, secPrefix);
    });
    // Check if section itself also has direct questions that aren't inside any part
    const directQuestions = extractRawQuestionsFromContainer(sec);
    const partsQuestionsCount = normalizedParts.reduce((acc, p) => acc + (p.questions?.length || 0), 0);
    if (partsQuestionsCount === 0 && directQuestions.length > 0) {
      normalizedParts[0] = normalizePart({
        ...normalizedParts[0],
        questions: directQuestions
      }, `${secPrefix}_p_1`, normalizedParts[0]?.title || 'Part 1', 0, secPrefix);
    }
  } else {
    // If section has direct questions instead of a parts array, wrap in Part 1
    const directQuestions = extractRawQuestionsFromContainer(sec);
    if (directQuestions.length > 0) {
      const p1 = normalizePart({
        id: `${secPrefix}_p_1`,
        title: 'Part 1',
        questions: directQuestions
      }, `${secPrefix}_p_1`, 'Part 1', 0, secPrefix);
      normalizedParts = [p1];
    } else {
      // Empty section skeleton
      normalizedParts = [{
        id: `${secPrefix}_p_1`,
        title: 'Part 1',
        partTotalMarks: '',
        questions: []
      }];
    }
  }

  return {
    ...sec,
    id: String(secId),
    name: String(secName),
    totalMarks: sec.totalMarks !== undefined ? sec.totalMarks : '',
    partNavigationMode: sec.partNavigationMode || 'sequential',
    isMultiPart: normalizedParts.length > 1,
    parts: normalizedParts
  };
};

/**
 * Universal Activity Questions Normalizer
 * 
 * Inspects the activity document and determines the single source of truth
 * for questions, parts, and sections. Safely handles:
 * - Empty default part skeletons (never hides real questions in sections or root)
 * - Single part / Multi-part activities
 * - Section-based activities
 * - Maps / object collections from Firestore
 * - Question deduplication and unique ID stability
 * 
 * @param {object} activity 
 * @returns {object} { isSectionBased, structureType, sections, parts, allQuestions, questionsById, totalQuestionCount }
 */
export const normalizeActivityQuestions = (activity) => {
  if (!activity || typeof activity !== 'object') {
    return {
      isSectionBased: false,
      structureType: 'empty',
      sections: [],
      parts: [{ id: 'part_1', title: 'Part 1', questions: [] }],
      allQuestions: [],
      questionsById: {},
      totalQuestionCount: 0
    };
  }

  const rawSections = toArraySafe(activity.sections);
  const rawParts = toArraySafe(activity.parts);
  const rawRootQuestions = extractRawQuestionsFromContainer(activity);

  // 1. Process Sections
  const normalizedSections = rawSections.map((sec, sIdx) => {
    return normalizeSection(sec, `sec_${sIdx + 1}`, `Section ${sIdx + 1}`, sIdx);
  });

  const sectionQuestionsCount = normalizedSections.reduce((total, sec) => {
    return total + (sec.parts || []).reduce((pTotal, p) => pTotal + (p.questions?.length || 0), 0);
  }, 0);

  // 2. Process Parts
  const normalizedParts = rawParts.map((p, pIdx) => {
    return normalizePart(p, `part_${pIdx + 1}`, `Part ${pIdx + 1}`, pIdx);
  });

  const partQuestionsCount = normalizedParts.reduce((total, p) => {
    return total + (p.questions?.length || 0), 0;
  }, 0);

  // 3. Process Root Questions
  const normalizedRootQuestions = rawRootQuestions.map((q, idx) => {
    return normalizeQuestion(q, `q_root_${idx + 1}`, idx);
  }).filter(Boolean);

  const rootQuestionsCount = normalizedRootQuestions.length;

  // 4. Decision Logic for Source of Truth
  const explicitPartMode = activity.partMode; // 'parts' | 'sections' | undefined
  let isSectionBased;
  let finalSections;
  let finalParts;
  let structureType;

  if (explicitPartMode === 'sections' && sectionQuestionsCount > 0) {
    // Explicitly section-based with questions in sections
    isSectionBased = true;
    finalSections = normalizedSections;
    structureType = 'sections';
  } else if (explicitPartMode === 'sections' && sectionQuestionsCount === 0 && partQuestionsCount > 0) {
    // Fallback to parts if sections has 0 questions but parts has real questions
    isSectionBased = false;
    finalParts = normalizedParts;
    structureType = normalizedParts.length > 1 ? 'multi_parts' : 'single_part';
  } else if (sectionQuestionsCount > 0 && partQuestionsCount === 0) {
    // CRITICAL FIX: Default empty Part skeleton in activity.parts had 0 questions,
    // but activity.sections contains the real questions!
    isSectionBased = true;
    finalSections = normalizedSections;
    structureType = 'sections';
  } else if (partQuestionsCount > 0) {
    // Direct parts have real questions
    isSectionBased = false;
    finalParts = normalizedParts;
    structureType = normalizedParts.length > 1 ? 'multi_parts' : 'single_part';
  } else if (sectionQuestionsCount > 0) {
    // Sections have questions
    isSectionBased = true;
    finalSections = normalizedSections;
    structureType = 'sections';
  } else if (rootQuestionsCount > 0) {
    // Questions stored at root level (activity.questions / questionList / items)
    isSectionBased = false;
    finalParts = [
      {
        id: (normalizedParts[0]?.id) || 'part_1',
        title: (normalizedParts[0]?.title) || 'Part 1',
        partTotalMarks: normalizedParts[0]?.partTotalMarks || '',
        questions: normalizedRootQuestions
      }
    ];
    structureType = 'direct_questions';
  } else {
    // No questions found anywhere (Empty activity)
    if (explicitPartMode === 'sections' && normalizedSections.length > 0) {
      isSectionBased = true;
      finalSections = normalizedSections;
      structureType = 'sections';
    } else if (normalizedParts.length > 0) {
      isSectionBased = false;
      finalParts = normalizedParts;
      structureType = normalizedParts.length > 1 ? 'multi_parts' : 'single_part';
    } else {
      isSectionBased = false;
      finalParts = [{ id: 'part_1', title: 'Part 1', questions: [] }];
      structureType = 'empty';
    }
  }

  // 5. Build global allQuestions list with guaranteed uniqueness and stable indexing
  const allQuestions = [];
  const questionsById = {};
  const seenIds = new Set();

  const registerQuestion = (q, fallbackId) => {
    if (!q || typeof q !== 'object') return null;
    let finalId = q.id || fallbackId;
    if (seenIds.has(finalId)) {
      finalId = `${finalId}_${allQuestions.length + 1}`;
    }
    seenIds.add(finalId);
    const updatedQ = { ...q, id: String(finalId) };
    allQuestions.push(updatedQ);
    questionsById[finalId] = updatedQ;
    return updatedQ;
  };

  if (isSectionBased) {
    finalSections = finalSections.map((sec, sIdx) => {
      const updatedParts = (sec.parts || []).map((p, pIdx) => {
        const updatedQs = (p.questions || []).map((q, qIdx) => {
          return registerQuestion(q, `sec_${sIdx + 1}_p_${pIdx + 1}_q_${qIdx + 1}`);
        }).filter(Boolean);
        return { ...p, questions: updatedQs };
      });
      return { ...sec, parts: updatedParts };
    });
  } else {
    finalParts = finalParts.map((p, pIdx) => {
      const updatedQs = (p.questions || []).map((q, qIdx) => {
        return registerQuestion(q, `p_${pIdx + 1}_q_${qIdx + 1}`);
      }).filter(Boolean);
      return { ...p, questions: updatedQs };
    });
  }

  return {
    isSectionBased,
    structureType,
    sections: finalSections,
    parts: finalParts,
    allQuestions,
    questionsById,
    totalQuestionCount: allQuestions.length
  };
};

/**
 * Safely extracts array of valid uploaded answer files for a question.
 * Only files with a valid non-empty URL string are counted.
 * Failed, cancelled, or pending uploads without a URL are not counted.
 * 
 * @param {string} questionId 
 * @param {object} answers 
 * @returns {Array<{ id?: string, url: string, name?: string, type?: string, size?: number }>}
 */
export const getQuestionUploadedFiles = (questionId, answers = {}) => {
  if (!answers || !questionId) return [];

  const raw = answers[questionId] || answers[`${questionId}_files`];

  // 1. Array of file objects
  if (Array.isArray(raw)) {
    return raw.filter((item) => item && typeof item === 'object' && typeof item.url === 'string' && item.url.trim().length > 0);
  }

  // 2. Single file object
  if (raw && typeof raw === 'object' && typeof raw.url === 'string' && raw.url.trim().length > 0) {
    return [raw];
  }

  // 3. String URL (e.g. storage download URL or data URI)
  if (typeof raw === 'string' && (raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('data:'))) {
    return [{
      id: `file_${questionId}_0`,
      url: raw,
      name: 'Uploaded Answer File',
      type: raw.match(/\.(jpg|jpeg|png|webp)/i) ? 'image' : 'pdf'
    }];
  }

  return [];
};

/**
 * Safely extracts the written description / notes for an upload or written question.
 * Checks dedicated keys (`${questionId}_notes`, `${questionId}_description`, `${questionId}_text`)
 * and nested properties. Treats whitespace-only text as empty.
 * 
 * @param {string} questionId 
 * @param {object} answers 
 * @returns {string}
 */
export const getQuestionDescriptionText = (questionId, answers = {}) => {
  if (!answers || !questionId) return '';

  // 1. Check dedicated notes/description/text keys
  const notesKey = answers[`${questionId}_notes`];
  if (typeof notesKey === 'string' && notesKey.trim().length > 0) {
    return notesKey;
  }
  const descKey = answers[`${questionId}_description`];
  if (typeof descKey === 'string' && descKey.trim().length > 0) {
    return descKey;
  }
  const textKey = answers[`${questionId}_text`];
  if (typeof textKey === 'string' && textKey.trim().length > 0) {
    return textKey;
  }

  // 2. Check main question entry
  const raw = answers[questionId];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    // If not a URL (i.e. it is written text, not a file URL string)
    if (!raw.startsWith('http://') && !raw.startsWith('https://') && !raw.startsWith('data:')) {
      return raw;
    }
  }

  // 3. Check object fields
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.notes === 'string' && raw.notes.trim().length > 0) {
      return raw.notes;
    }
    if (typeof raw.description === 'string' && raw.description.trim().length > 0) {
      return raw.description;
    }
    if (typeof raw.text === 'string' && raw.text.trim().length > 0) {
      return raw.text;
    }
  }

  return '';
};

/**
 * Unified answer validator for any question type (Upload, MCQ, Written).
 * Single source of truth across student attendance, final submit validation,
 * review summary, and admin grading.
 * 
 * For Upload questions:
 * Answered = Valid written description OR Successfully uploaded file.
 * - Description only -> Answered
 * - File only -> Answered
 * - Both description and file -> Answered
 * - Neither -> Unanswered
 * 
 * @param {object|string} questionOrId Question object or Question ID string
 * @param {object} answers Full answers map
 * @returns {boolean}
 */
export const isQuestionAnswered = (questionOrId, answers = {}) => {
  if (!questionOrId || !answers) return false;

  const isObject = typeof questionOrId === 'object';
  const qId = isObject ? (questionOrId.id || questionOrId._id || questionOrId.questionId) : questionOrId;
  if (!qId) return false;

  const rawType = isObject ? String(questionOrId.type || questionOrId.questionType || '').toLowerCase().trim() : '';

  const isUpload =
    rawType === 'upload' ||
    rawType === 'upload_paper' ||
    rawType === 'uploadpaper' ||
    rawType === 'upload_file' ||
    rawType === 'upload-file' ||
    rawType === 'file_upload' ||
    rawType === 'fileupload';

  const isWritten =
    rawType === 'written' ||
    rawType === 'text' ||
    rawType === 'descriptive' ||
    rawType === 'essay';

  const isMcq =
    rawType === 'mcq' ||
    rawType === 'multiple_choice' ||
    rawType === 'single';

  const uploadedFiles = getQuestionUploadedFiles(qId, answers);
  const descriptionText = getQuestionDescriptionText(qId, answers);
  const hasValidFile = uploadedFiles.length > 0;
  const hasValidDescription = typeof descriptionText === 'string' && descriptionText.trim().length > 0;

  // 1. Explicit Upload Question Type
  // Answered if at least ONE of: valid description OR successfully uploaded file
  if (isUpload) {
    return hasValidFile || hasValidDescription;
  }

  // 2. Explicit Written Question Type
  if (isWritten) {
    const rawVal = answers[qId];
    if (typeof rawVal === 'string' && rawVal.trim().length > 0) return true;
    return hasValidDescription;
  }

  // 3. Explicit MCQ Question Type
  if (isMcq) {
    const mcqVal = answers[qId];
    if (Array.isArray(mcqVal)) return mcqVal.length > 0;
    if (typeof mcqVal === 'number') return true;
    if (mcqVal !== undefined && mcqVal !== null && mcqVal !== '') return true;
    return false;
  }

  // 4. Fallback when type is unknown or questionOrId is just an ID
  if (hasValidFile) return true;
  if (hasValidDescription) return true;

  const val = answers[qId];
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'number') return true;
  if (typeof val === 'string' && val.trim().length > 0) return true;
  if (val !== undefined && val !== null && val !== '') return true;

  return false;
};

