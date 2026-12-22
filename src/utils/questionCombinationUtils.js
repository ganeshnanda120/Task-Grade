import { isQuestionAnswered } from './questionUtils.js';

export const COMBINATION_OPERATORS = {
  AND: 'AND',
  OR: 'OR'
};

export const OR_SCOPES = {
  TARGET_ONLY: 'TARGET_ONLY',
  COMBINED_AND_GROUP: 'COMBINED_AND_GROUP'
};

const EPSILON = 1e-6;

const uid = (prefix = 'node') =>
  `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

export const createQuestionNode = (questionId, nodeId = null) => ({
  id: nodeId || uid('qnode'),
  nodeType: 'question',
  questionId: String(questionId)
});

export const createGroupNode = (operator, children = [], nodeId = null, isExplicitGroup = false) => ({
  id: nodeId || uid(operator === COMBINATION_OPERATORS.OR ? 'or' : 'and'),
  nodeType: 'group',
  operator: operator === COMBINATION_OPERATORS.OR ? COMBINATION_OPERATORS.OR : COMBINATION_OPERATORS.AND,
  isExplicitGroup: Boolean(isExplicitGroup || operator === COMBINATION_OPERATORS.OR),
  children: Array.isArray(children) ? children : []
});

/**
 * Ensures a valid combinationTree for any part.
 * Backward compatible: if part.combinationTree is absent, builds a top-level AND
 * group from part.questions. Also appends any orphaned questions and prunes deleted ones.
 */
export const normalizeCombinationTree = (part = {}) => {
  const questions = Array.isArray(part?.questions) ? part.questions : [];
  const validIds = new Set(questions.map((q) => String(q.id)));

  const sanitizeNode = (node, seenQIds) => {
    if (!node || typeof node !== 'object') return null;
    if (node.nodeType === 'question') {
      const qId = String(node.questionId || '');
      if (!validIds.has(qId) || seenQIds.has(qId)) return null;
      seenQIds.add(qId);
      return {
        id: node.id || uid('qnode'),
        nodeType: 'question',
        questionId: qId
      };
    }
    if (node.nodeType === 'group') {
      const op = node.operator === COMBINATION_OPERATORS.OR
        ? COMBINATION_OPERATORS.OR
        : COMBINATION_OPERATORS.AND;
      const children = (Array.isArray(node.children) ? node.children : [])
        .map((c) => sanitizeNode(c, seenQIds))
        .filter(Boolean);
      if (children.length === 0) return null;
      if (children.length === 1) return children[0];
      return {
        id: node.id || uid(op === COMBINATION_OPERATORS.OR ? 'or' : 'and'),
        nodeType: 'group',
        operator: op,
        isExplicitGroup: Boolean(node.isExplicitGroup || op === COMBINATION_OPERATORS.OR || (node.id && node.id !== 'root_and')),
        children
      };
    }
    return null;
  };

  const seenQIds = new Set();
  let root = part?.combinationTree ? sanitizeNode(part.combinationTree, seenQIds) : null;

  const missingNodes = questions
    .filter((q) => q?.id && !seenQIds.has(String(q.id)))
    .map((q) => {
      seenQIds.add(String(q.id));
      return createQuestionNode(q.id);
    });

  if (!root) {
    return createGroupNode(COMBINATION_OPERATORS.AND, missingNodes, 'root_and');
  }

  if (root.nodeType === 'question') {
    root = createGroupNode(COMBINATION_OPERATORS.AND, [root, ...missingNodes], 'root_and', false);
  } else if (missingNodes.length > 0) {
    if (root.operator === COMBINATION_OPERATORS.AND && !root.isExplicitGroup) {
      root = { ...root, children: [...root.children, ...missingNodes] };
    } else {
      root = createGroupNode(COMBINATION_OPERATORS.AND, [root, ...missingNodes], 'root_and', false);
    }
  }

  return root;
};

/**
 * Recursively calculates logical marks for a combination node.
 * - Leaf question: question.marks
 * - AND group: sum of all children
 * - OR group: marks of one branch (validating all branches have equal marks)
 */
export const calculateCombinationMarks = (node, questionsById = {}) => {
  if (!node) return { marks: 0, errors: [] };

  if (node.nodeType === 'question') {
    const q = questionsById[String(node.questionId)];
    if (!q) return { marks: 0, errors: [`Missing question ${node.questionId}`] };
    const raw = q.marks;
    if (raw === null || raw === undefined || raw === '' || Number.isNaN(Number(raw))) {
      return { marks: 0, errors: [`Question "${q.questionText || q.id}" has invalid or empty marks.`] };
    }
    const num = Number(raw);
    if (num < 0) {
      return { marks: 0, errors: [`Question "${q.questionText || q.id}" cannot have negative marks.`] };
    }
    return { marks: num, errors: [] };
  }

  const children = Array.isArray(node.children) ? node.children : [];
  if (children.length === 0) return { marks: 0, errors: [] };

  const childResults = children.map((c) => calculateCombinationMarks(c, questionsById));
  const errors = childResults.flatMap((r) => r.errors);

  if (node.operator === COMBINATION_OPERATORS.OR) {
    const firstMarks = childResults[0].marks;
    for (let i = 1; i < childResults.length; i += 1) {
      if (Math.abs(childResults[i].marks - firstMarks) > EPSILON) {
        errors.push(
          `OR alternatives must have equal marks (branch 1 has ${firstMarks} marks, branch ${i + 1} has ${childResults[i].marks} marks).`
        );
      }
    }
    return { marks: firstMarks, errors };
  }

  const total = childResults.reduce((sum, r) => sum + r.marks, 0);
  return { marks: Number(total.toFixed(4)), errors };
};

export const buildQuestionsByIdMap = (questions = []) => {
  const map = {};
  (questions || []).forEach((q) => {
    if (q?.id) map[String(q.id)] = q;
  });
  return map;
};

/**
 * Validates a part's combination tree and marks against configured targetMarks.
 */
export const validatePartCombinations = (part = {}, configuredTotalMarks = 0, { requirePositiveMarks = false } = {}) => {
  const questions = Array.isArray(part?.questions) ? part.questions : [];
  const questionsById = buildQuestionsByIdMap(questions);
  const tree = normalizeCombinationTree(part);
  const { marks: calculatedMarks, errors } = calculateCombinationMarks(tree, questionsById);

  if (requirePositiveMarks) {
    questions.forEach((q, idx) => {
      if (q.marks === null || q.marks === undefined || q.marks === '' || Number(q.marks) <= 0) {
        errors.push(`Question ${idx + 1} must have positive marks (> 0).`);
      }
    });
  }

  const target = Number(configuredTotalMarks) || 0;
  const remainingMarks = target > 0 ? Number((target - calculatedMarks).toFixed(4)) : null;
  const exceededBy = target > 0 && calculatedMarks > target + EPSILON
    ? Number((calculatedMarks - target).toFixed(4))
    : 0;

  if (exceededBy > 0) {
    errors.push(
      `Total marks exceeded! Question marks: ${calculatedMarks}, Activity total marks: ${target}, Exceeded by: ${exceededBy} marks.`
    );
  }

  return {
    valid: errors.length === 0,
    calculatedMarks,
    configuredTotalMarks: target,
    remainingMarks,
    exceededBy,
    errors,
    tree
  };
};

/**
 * Finds the parent chain [root, ..., parent, target] for a questionId in the tree.
 */
export const findNodePathByQuestionId = (node, targetQuestionId, path = []) => {
  if (!node) return null;
  const nextPath = [...path, node];
  if (node.nodeType === 'question') {
    return String(node.questionId) === String(targetQuestionId) ? nextPath : null;
  }
  for (const child of node.children || []) {
    const found = findNodePathByQuestionId(child, targetQuestionId, nextPath);
    if (found) return found;
  }
  return null;
};

/**
 * Checks if a question is immediately inside an AND group (which itself may be inside an OR or root)
 * such that applying OR on it offers the Case B scope prompt:
 * "Apply OR to which questions? 1. Only Question B  2. Both Question A and Question B"
 */
export const getAndThenOrScopeContext = (part, targetQuestionId) => {
  const tree = normalizeCombinationTree(part);
  const path = findNodePathByQuestionId(tree, targetQuestionId);
  if (!path || path.length < 2) return null;
  const parent = path[path.length - 2];
  if (
    parent.nodeType === 'group' &&
    parent.operator === COMBINATION_OPERATORS.AND &&
    parent.isExplicitGroup &&
    parent.children.length >= 2
  ) {
    const questionsById = buildQuestionsByIdMap(part.questions);
    const parentMarks = calculateCombinationMarks(parent, questionsById).marks;
    const targetNode = path[path.length - 1];
    const targetMarks = calculateCombinationMarks(targetNode, questionsById).marks;
    return {
      parentAndNode: parent,
      targetNode,
      targetMarks,
      combinedGroupMarks: parentMarks,
      siblingCount: parent.children.length
    };
  }
  return null;
};

const replaceNodeInTree = (node, targetNodeId, replacer) => {
  if (!node) return node;
  if (node.id === targetNodeId) {
    return replacer(node);
  }
  if (node.nodeType === 'group') {
    return {
      ...node,
      children: (node.children || []).map((c) => replaceNodeInTree(c, targetNodeId, replacer))
    };
  }
  return node;
};

/**
 * Inserts a new question into part.combinationTree using OR or AND relative to targetQuestionId.
 * Supports:
 * - OR on standalone/OR-member question -> adds to OR group
 * - OR on AND-member question -> scope = TARGET_ONLY (A AND (B OR C)) or COMBINED_AND_GROUP ((A AND B) OR C)
 * - AND on OR-member question -> (A OR B) AND C (wraps OR group inside AND, never adds C as an OR alternative)
 * - AND on standalone/AND-member question -> adds to AND group
 */
export const applyCombinationOperator = ({
  part,
  targetQuestionId,
  newQuestion,
  operator,
  orScope = OR_SCOPES.TARGET_ONLY
}) => {
  const tree = normalizeCombinationTree(part);
  const newLeaf = createQuestionNode(newQuestion.id);
  const path = findNodePathByQuestionId(tree, targetQuestionId);

  let nextTree;

  if (!path) {
    if (operator === COMBINATION_OPERATORS.AND) {
      nextTree = tree.operator === COMBINATION_OPERATORS.AND
        ? { ...tree, children: [...tree.children, newLeaf] }
        : createGroupNode(COMBINATION_OPERATORS.AND, [tree, newLeaf]);
    } else {
      nextTree = createGroupNode(COMBINATION_OPERATORS.OR, [tree, newLeaf]);
    }
  } else {
    const targetLeaf = path[path.length - 1];
    const parent = path.length >= 2 ? path[path.length - 2] : null;
    const grandParent = path.length >= 3 ? path[path.length - 3] : null;

    if (operator === COMBINATION_OPERATORS.OR) {
      if (parent && parent.nodeType === 'group' && parent.operator === COMBINATION_OPERATORS.OR) {
        // Already in an OR group -> append new alternative branch
        nextTree = replaceNodeInTree(tree, parent.id, (n) => ({
          ...n,
          isExplicitGroup: true,
          children: [...n.children, newLeaf]
        }));
      } else if (
        orScope === OR_SCOPES.COMBINED_AND_GROUP &&
        parent &&
        parent.nodeType === 'group' &&
        parent.operator === COMBINATION_OPERATORS.AND &&
        parent.isExplicitGroup
      ) {
        // Case B Option 2: (A AND B) OR C
        if (grandParent && grandParent.nodeType === 'group' && grandParent.operator === COMBINATION_OPERATORS.OR) {
          nextTree = replaceNodeInTree(tree, grandParent.id, (n) => ({
            ...n,
            isExplicitGroup: true,
            children: [...n.children, newLeaf]
          }));
        } else {
          nextTree = replaceNodeInTree(tree, parent.id, (n) =>
            createGroupNode(COMBINATION_OPERATORS.OR, [n, newLeaf], null, true)
          );
        }
      } else {
        // Case B Option 1 or standalone: A AND (B OR C) or (A OR B)
        nextTree = replaceNodeInTree(tree, targetLeaf.id, (n) =>
          createGroupNode(COMBINATION_OPERATORS.OR, [n, newLeaf], null, true)
        );
      }
    } else {
      // operator === AND
      if (parent && parent.nodeType === 'group' && parent.operator === COMBINATION_OPERATORS.OR) {
        // Case A: (A OR B) AND C -> attach C at the enclosing explicit AND level (or wrap the OR group in an explicit AND)
        if (grandParent && grandParent.nodeType === 'group' && grandParent.operator === COMBINATION_OPERATORS.AND && grandParent.isExplicitGroup) {
          const orIdx = grandParent.children.findIndex((c) => c.id === parent.id);
          const updatedChildren = [...grandParent.children];
          updatedChildren.splice(orIdx + 1, 0, newLeaf);
          nextTree = replaceNodeInTree(tree, grandParent.id, (n) => ({
            ...n,
            isExplicitGroup: true,
            children: updatedChildren
          }));
        } else {
          nextTree = replaceNodeInTree(tree, parent.id, (n) =>
            createGroupNode(COMBINATION_OPERATORS.AND, [n, newLeaf], null, true)
          );
        }
      } else if (parent && parent.nodeType === 'group' && parent.operator === COMBINATION_OPERATORS.AND && parent.isExplicitGroup) {
        const tIdx = parent.children.findIndex((c) => c.id === targetLeaf.id);
        const updatedChildren = [...parent.children];
        updatedChildren.splice(tIdx + 1, 0, newLeaf);
        nextTree = replaceNodeInTree(tree, parent.id, (n) => ({
          ...n,
          isExplicitGroup: true,
          children: updatedChildren
        }));
      } else {
        nextTree = replaceNodeInTree(tree, targetLeaf.id, (n) =>
          createGroupNode(COMBINATION_OPERATORS.AND, [n, newLeaf], null, true)
        );
      }
    }
  }

  // Insert newQuestion right after targetQuestionId in flat questions list for clean ordering
  const existingQs = Array.isArray(part?.questions) ? [...part.questions] : [];
  const targetIdx = existingQs.findIndex((q) => String(q.id) === String(targetQuestionId));
  if (targetIdx >= 0) {
    existingQs.splice(targetIdx + 1, 0, newQuestion);
  } else {
    existingQs.push(newQuestion);
  }

  return annotateQuestionsWithCombinationMetadata({
    ...part,
    questions: existingQs,
    combinationTree: nextTree
  });
};

/**
 * Synchronizes marks across all direct-question sibling branches in the same OR group
 * whenever one OR alternative's marks are edited.
 */
export const syncOrGroupMarksForQuestion = (part, editedQuestionId, newMarks) => {
  const tree = normalizeCombinationTree(part);
  const path = findNodePathByQuestionId(tree, editedQuestionId);
  const parent = path && path.length >= 2 ? path[path.length - 2] : null;
  if (!parent || parent.nodeType !== 'group' || parent.operator !== COMBINATION_OPERATORS.OR) {
    return part;
  }

  const siblingDirectQIds = new Set(
    (parent.children || [])
      .filter((c) => c.nodeType === 'question')
      .map((c) => String(c.questionId))
  );

  const updatedQuestions = (part.questions || []).map((q) =>
    siblingDirectQIds.has(String(q.id)) ? { ...q, marks: newMarks } : q
  );

  return {
    ...part,
    questions: updatedQuestions
  };
};

/**
 * Annotates every question in part.questions with combination metadata
 * (parentCombinationId, alternativeGroupId, combinationOperator, displayOrder, isOptionalAlternative).
 */
export const annotateQuestionsWithCombinationMetadata = (part) => {
  const tree = normalizeCombinationTree(part);
  const metaByQId = {};
  let orderSeq = 0;

  const walk = (node, parentGroup = null, nearestOrGroup = null) => {
    if (!node) return;
    if (node.nodeType === 'question') {
      metaByQId[String(node.questionId)] = {
        combinationNodeId: node.id,
        parentCombinationId: parentGroup?.id || null,
        alternativeGroupId: nearestOrGroup?.id || null,
        combinationOperator: parentGroup?.operator || null,
        isOptionalAlternative: Boolean(nearestOrGroup),
        displayOrder: orderSeq++
      };
      return;
    }
    const nextOr = node.operator === COMBINATION_OPERATORS.OR ? node : nearestOrGroup;
    (node.children || []).forEach((child) => walk(child, node, nextOr));
  };

  walk(tree, null, null);

  const annotatedQuestions = (part.questions || []).map((q) => ({
    ...q,
    ...(metaByQId[String(q.id)] || {})
  }));

  return {
    ...part,
    combinationTree: tree,
    questions: annotatedQuestions
  };
};

/**
 * Removes a question from part.questions and prunes it from combinationTree.
 */
export const removeQuestionFromPart = (part, questionId) => {
  const remaining = (part.questions || []).filter((q) => String(q.id) !== String(questionId));
  const nextPart = {
    ...part,
    questions: remaining
  };
  const nextTree = normalizeCombinationTree(nextPart);
  return annotateQuestionsWithCombinationMetadata({
    ...nextPart,
    combinationTree: nextTree
  });
};

/**
 * Resolves which branch of an OR group is selected by the participant.
 * Priority:
 * 1. Explicit selection in answers.__orSelections[orNode.id]
 * 2. Branch that already has answered question(s)
 * 3. First branch (default fallback for evaluation if none answered)
 */
export const resolveSelectedOrBranch = (orNode, answers = {}, questionsById = {}, { allowDefaultFirst = true } = {}) => {
  const children = Array.isArray(orNode?.children) ? orNode.children : [];
  if (children.length === 0) return null;

  const selections = answers?.__orSelections || {};
  const explicitId = selections[orNode.id];
  if (explicitId) {
    const matched = children.find((c) => c.id === explicitId);
    if (matched) return matched;
  }

  // Infer from answers if participant answered one branch
  const hasAnyAnswerInNode = (node) => {
    if (!node) return false;
    if (node.nodeType === 'question') {
      const q = questionsById[String(node.questionId)] || { id: node.questionId };
      return isQuestionAnswered(q, answers);
    }
    return (node.children || []).some((c) => hasAnyAnswerInNode(c));
  };

  const answeredChild = children.find((c) => hasAnyAnswerInNode(c));
  if (answeredChild) return answeredChild;

  return allowDefaultFirst ? children[0] : null;
};

/**
 * Returns the Set of active question IDs along the participant's selected OR branches
 * and all compulsory AND branches. Unselected OR branches are excluded.
 */
export const getActiveQuestionIdsForAnswers = (part, answers = {}) => {
  const tree = normalizeCombinationTree(part);
  const questionsById = buildQuestionsByIdMap(part?.questions || []);
  const activeIds = new Set();

  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 'question') {
      activeIds.add(String(node.questionId));
      return;
    }
    if (node.operator === COMBINATION_OPERATORS.OR) {
      const selected = resolveSelectedOrBranch(node, answers, questionsById, { allowDefaultFirst: true });
      if (selected) walk(selected);
      return;
    }
    (node.children || []).forEach((c) => walk(c));
  };

  walk(tree);
  return activeIds;
};

/**
 * Checks whether a combination node is satisfied (answered) by the participant.
 */
export const isCombinationNodeAnswered = (node, answers = {}, questionsById = {}) => {
  if (!node) return true;
  if (node.nodeType === 'question') {
    const q = questionsById[String(node.questionId)] || { id: node.questionId };
    return isQuestionAnswered(q, answers);
  }
  const children = Array.isArray(node.children) ? node.children : [];
  if (children.length === 0) return true;

  if (node.operator === COMBINATION_OPERATORS.OR) {
    const selected = resolveSelectedOrBranch(node, answers, questionsById, { allowDefaultFirst: false });
    if (!selected) return false;
    return isCombinationNodeAnswered(selected, answers, questionsById);
  }

  return children.every((c) => isCombinationNodeAnswered(c, answers, questionsById));
};

/**
 * Counts logical answered & unanswered requirements for a part (respecting OR choices).
 */
export const getCombinationProgressCounts = (part, answers = {}) => {
  const tree = normalizeCombinationTree(part);
  const questionsById = buildQuestionsByIdMap(part?.questions || []);
  const activeIds = getActiveQuestionIdsForAnswers(part, answers);

  let totalRequired = 0;
  let answeredCount = 0;

  activeIds.forEach((qId) => {
    totalRequired += 1;
    const q = questionsById[qId] || { id: qId };
    if (isQuestionAnswered(q, answers)) {
      answeredCount += 1;
    }
  });

  const allSatisfied = isCombinationNodeAnswered(tree, answers, questionsById);
  return {
    totalRequired,
    answeredCount,
    unansweredCount: Math.max(0, totalRequired - answeredCount),
    allSatisfied
  };
};

const indexToLetter = (idx) => {
  let n = idx;
  let result = '';
  while (n >= 0) {
    result = String.fromCharCode(97 + (n % 26)) + result;
    n = Math.floor(n / 26) - 1;
  }
  return result;
};

/**
 * Computes dynamic presentation numbering for a part's combination tree.
 * Rules:
 * - Independent top-level items get main numbers: 1, 2, 3...
 * - OR alternatives share the same number (e.g. 1 and 1, or 1.b and 1.b).
 * - AND-connected items get lettered sub-questions (1.a, 1.b, 1.c...).
 * - In (A AND B) OR C, single-question branch C alongside an AND branch gets 1.a.
 * Never mutates permanent question IDs.
 */
export const computeDynamicQuestionNumbering = (part = {}) => {
  const tree = normalizeCombinationTree(part);
  const labelsByQuestionId = {};
  const mainNumberByQuestionId = {};

  const topLevelItems =
    tree.nodeType === 'group' &&
    tree.operator === COMBINATION_OPERATORS.AND &&
    !tree.isExplicitGroup
      ? tree.children || []
      : [tree];

  const assign = (node, prefix, mainNum) => {
    if (!node) return;
    if (node.nodeType === 'question') {
      labelsByQuestionId[String(node.questionId)] = prefix;
      mainNumberByQuestionId[String(node.questionId)] = mainNum;
      return;
    }

    const children = node.children || [];
    if (node.operator === COMBINATION_OPERATORS.OR) {
      const hasAndBranch = children.some(
        (c) => c.nodeType === 'group' && c.operator === COMBINATION_OPERATORS.AND
      );
      children.forEach((child) => {
        if (hasAndBranch && child.nodeType === 'question') {
          assign(child, `${prefix}.a`, mainNum);
        } else {
          assign(child, prefix, mainNum);
        }
      });
      return;
    }

    // Explicit AND group -> lettered sub-questions (.a, .b, .c...)
    children.forEach((child, idx) => {
      const letter = indexToLetter(idx);
      assign(child, `${prefix}.${letter}`, mainNum);
    });
  };

  topLevelItems.forEach((item, idx) => {
    const mainNum = String(idx + 1);
    assign(item, mainNum, mainNum);
  });

  return {
    labelsByQuestionId,
    mainNumberByQuestionId,
    topLevelCount: topLevelItems.length
  };
};

