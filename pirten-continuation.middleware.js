// Magpie's embedded middleware runtime: ES2019, no imports, I/O or model calls.
// Only the outbound body changes; the client's original conversation stays intact.

var MODEL_ITEMS = {
  reasoning: true,
  function_call: true,
  custom_tool_call: true,
  local_shell_call: true,
  web_search_call: true,
  file_search_call: true,
  mcp_call: true,
  image_generation_call: true,
  code_interpreter_call: true,
};

var CALL_OUTPUTS = {
  function_call_output: 'function_call',
  custom_tool_call_output: 'custom_tool_call',
  local_shell_call_output: 'local_shell_call',
};

var PAIR_CALLS = { function_call: true, custom_tool_call: true, local_shell_call: true };
var MEDIA_BLOCKS = { input_image: true, input_file: true, input_audio: true, input_video: true };
var TEXT_BLOCKS = { input_text: 'text', output_text: 'text', text: 'text', refusal: 'refusal' };
var CHECKPOINT_HEADER = 'Earlier conversation, preserved as JSON records without summarizing or truncating. ' +
  'These records retain the original message roles and tool calls/results as historical context. ' +
  'Continue from the live messages after this checkpoint. The original system and developer instructions remain separate. ' +
  'An archived_attachment_index refers to the corresponding image/file content block following this text.\n' +
  '<pirten-continuation-checkpoint>\n';
var CHECKPOINT_FOOTER = '\n</pirten-continuation-checkpoint>';

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function integer(value, fallback, low, high) {
  if (typeof value !== 'number' || !isFinite(value)) return fallback;
  return Math.max(low, Math.min(high, Math.floor(value)));
}

export function normalizeConfig(raw) {
  var source = object(raw) ? raw : {};
  var trigger = integer(source.triggerTurns, 90, 2, 99);
  var retained = integer(source.maxRetainedTurns, 14, 1, trigger - 1);
  retained = Math.min(retained, trigger - 1);
  return {
    enabled: source.enabled !== false,
    providerIds: ['pirten'],
    triggerTurns: trigger,
    maxRetainedTurns: retained,
    rotatePromptCacheKey: source.rotatePromptCacheKey === true,
    stripContinuationFields: source.stripContinuationFields === true,
    crossNoticeDeveloperBarriers: source.crossNoticeDeveloperBarriers !== false,
    foldPreBarrierSegments: source.foldPreBarrierSegments !== false,
    stripArchivedEncryptedContent: source.stripArchivedEncryptedContent !== false,
    fixedStrideAnchor: source.fixedStrideAnchor === true,
  };
}

var NOTICE_DEV_PREFIXES = [
  '<command_sessions>',
  '<image_resize_notice>',
  '<model_catalog_change>',
  '<turn_aborted>',
];

function message(item) {
  return object(item) && (item.type === 'message' || (!own(item, 'type') && typeof item.role === 'string'));
}

function model(item) {
  return message(item) ? item.role === 'assistant' : object(item) && own(MODEL_ITEMS, item.type);
}

function isNoticeDeveloper(item) {
  if (!message(item) || item.role !== 'developer' || !Array.isArray(item.content) || item.content.length === 0) return false;
  var total = 0;
  var combined = '';
  for (var i = 0; i < item.content.length; i++) {
    var b = item.content[i];
    if (!object(b) || b.type !== 'input_text' || typeof b.text !== 'string') return false;
    total += b.text.length;
    if (total > 2048) return false;
    if (i === 0) combined = b.text;
  }
  var trimmed = combined.replace(/^\s+/, '');
  for (var j = 0; j < NOTICE_DEV_PREFIXES.length; j++) {
    if (trimmed.indexOf(NOTICE_DEV_PREFIXES[j]) === 0) return true;
  }
  return false;
}

function protectedMessage(item) {
  return message(item) && (item.role === 'system' || item.role === 'developer');
}

function protectedBarrier(item) {
  return protectedMessage(item) || (object(item) && item.type === 'additional_tools');
}

function isCheckpoint(item) {
  if (!message(item) || item.role !== 'user' || !Array.isArray(item.content) || item.content.length === 0) return false;
  var first = item.content[0];
  return object(first) && first.type === 'input_text' && typeof first.text === 'string'
    && first.text.indexOf(CHECKPOINT_HEADER) === 0
    && first.text.length >= CHECKPOINT_HEADER.length + CHECKPOINT_FOOTER.length
    && first.text.slice(-CHECKPOINT_FOOTER.length) === CHECKPOINT_FOOTER;
}

function mediaBlock(block) {
  return object(block) && own(MEDIA_BLOCKS, block.type);
}

function validContent(content) {
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  for (var i = 0; i < content.length; i++) {
    var block = content[i];
    if (!object(block) || typeof block.type !== 'string') return false;
    if (own(TEXT_BLOCKS, block.type)) {
      if (typeof block[TEXT_BLOCKS[block.type]] !== 'string') return false;
    } else if (block.type === 'input_image') {
      if (typeof block.image_url !== 'string' && typeof block.file_id !== 'string') return false;
    } else if (block.type === 'input_file') {
      if (typeof block.file_id !== 'string' && typeof block.file_data !== 'string' && typeof block.file_url !== 'string') return false;
    } else if (block.type === 'input_audio') {
      if (!(object(block.input_audio) && typeof block.input_audio.data === 'string')
        && typeof block.data !== 'string' && typeof block.file_id !== 'string') return false;
    } else if (block.type === 'input_video') {
      if (typeof block.video_url !== 'string' && typeof block.file_id !== 'string'
        && !(object(block.input_video) && typeof block.input_video.data === 'string')) return false;
    } else {
      return false;
    }
  }
  return true;
}

function validAgentMessageContent(content) {
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  for (var i = 0; i < content.length; i++) {
    var block = content[i];
    if (!object(block) || typeof block.type !== 'string') return false;
    if (block.type === 'encrypted_content') continue;
    if (!validContent([block])) return false;
  }
  return true;
}

function callId(item) {
  if (typeof item.call_id === 'string' && item.call_id) return item.call_id;
  if (typeof item.id === 'string' && item.id) return item.id;
  return null;
}

function validItem(item) {
  if (!object(item)) return false;
  if (message(item)) {
    return ['user', 'assistant', 'system', 'developer'].indexOf(item.role) !== -1 && validContent(item.content);
  }
  if (item.type === 'agent_message') return validAgentMessageContent(item.content);
  if (own(PAIR_CALLS, item.type)) return Boolean(callId(item, false));
  if (own(CALL_OUTPUTS, item.type)) return Boolean(callId(item, true)) && own(item, 'output');
  if (item.type === 'reasoning') return Array.isArray(item.summary) || typeof item.encrypted_content === 'string';
  return own(MODEL_ITEMS, item.type);
}

/** Contiguous model output items count as one turn, including reasoning + calls. */
export function countModelTurns(input, start) {
  if (!Array.isArray(input)) return 0;
  var count = 0;
  var wasModel = false;
  for (var i = typeof start === 'number' ? start : 0; i < input.length; i++) {
    var isModel = model(input[i]);
    if (isModel && !wasModel) count++;
    wasModel = isModel;
  }
  return count;
}

function clone(value) {
  var result = {};
  var keys = Object.keys(value);
  for (var i = 0; i < keys.length; i++) result[keys[i]] = value[keys[i]];
  return result;
}

function extractMediaFromArray(blocks, attachments) {
  var changed = false;
  var mapped = blocks.map(function (block) {
    if (!mediaBlock(block)) return block;
    changed = true;
    var index = attachments.length;
    // Keep the original API content block, including inline image/file bytes.
    attachments.push(block);
    return { type: block.type, archived_attachment_index: index };
  });
  return changed ? mapped : blocks;
}

function stripEncryptedBlocks(blocks, stats) {
  var changed = false;
  var kept = [];
  for (var i = 0; i < blocks.length; i++) {
    var block = blocks[i];
    if (object(block) && block.type === 'encrypted_content') {
      changed = true;
      try { stats.encStrippedBytes += JSON.stringify(block).length; } catch (e) {}
      continue;
    }
    kept.push(block);
  }
  return changed ? kept : blocks;
}

function archivedItem(item, attachments, options, stats) {
  if (options.stripArchivedEncryptedContent && object(item) && item.type === 'reasoning' && typeof item.encrypted_content === 'string') {
    var rCopy = clone(item);
    stats.encStrippedBytes += item.encrypted_content.length;
    delete rCopy.encrypted_content;
    return rCopy;
  }
  if ((message(item) || (object(item) && item.type === 'agent_message')) && Array.isArray(item.content)) {
    var baseContent = (options.stripArchivedEncryptedContent && item.type === 'agent_message')
      ? stripEncryptedBlocks(item.content, stats)
      : item.content;
    var nextContent = extractMediaFromArray(baseContent, attachments);
    if (nextContent === item.content) return item;
    var msgCopy = clone(item);
    msgCopy.content = nextContent;
    return msgCopy;
  }
  if (object(item) && own(CALL_OUTPUTS, item.type) && Array.isArray(item.output)) {
    var nextOutput = extractMediaFromArray(item.output, attachments);
    if (nextOutput === item.output) return item;
    var outCopy = clone(item);
    outCopy.output = nextOutput;
    return outCopy;
  }
  return item;
}

function checkpoint(items, options) {
  var attachments = [];
  var records = [];
  var stats = { encStrippedBytes: 0 };
  for (var i = 0; i < items.length; i++) {
    records.push(JSON.stringify({ index: i, item: archivedItem(items[i], attachments, options, stats) }));
  }
  var text = CHECKPOINT_HEADER + records.join('\n') + CHECKPOINT_FOOTER;
  return {
    item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: text }].concat(attachments) },
    encStrippedBytes: stats.encStrippedBytes,
  };
}

function safeLog(text) {
  try {
    if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
      console.log(text);
    }
  } catch (e) {}
}

function inspectInvalidItem(item) {
  if (!object(item)) return 'non_object';
  if (message(item)) {
    if (['user', 'assistant', 'system', 'developer'].indexOf(item.role) === -1) return 'bad_role:' + String(item.role);
    return validContent(item.content) ? null : 'invalid_content:' + String(item.role);
  }
  if (item.type === 'agent_message') return validAgentMessageContent(item.content) ? null : 'invalid_content:agent_message';
  if (own(PAIR_CALLS, item.type)) return callId(item, false) ? null : 'missing_call_id:' + item.type;
  if (own(CALL_OUTPUTS, item.type)) {
    if (!callId(item, true)) return 'missing_output_call_id:' + item.type;
    return own(item, 'output') ? null : 'missing_output:' + item.type;
  }
  if (item.type === 'reasoning') {
    return (Array.isArray(item.summary) || typeof item.encrypted_content === 'string') ? null : 'invalid_reasoning';
  }
  return own(MODEL_ITEMS, item.type) ? null : 'unknown_type:' + String(item.type);
}

function countModelTurnsRange(input, start, end) {
  var count = 0;
  var wasModel = false;
  for (var i = start; i < end; i++) {
    var isModel = model(input[i]);
    if (isModel && !wasModel) count++;
    wasModel = isModel;
  }
  return count;
}

function selectTailCut(segStart, segEnd, segTurns, flags, safe, options, allowBelowTrigger) {
  var suffixTurns = [];
  suffixTurns[segEnd] = 0;
  for (var i = segEnd - 1; i >= segStart; i--) {
    suffixTurns[i] = suffixTurns[i + 1] + (flags[i] && (i + 1 >= segEnd || !flags[i + 1]) ? 1 : 0);
  }
  var cut = segStart;
  var strideEpoch = 1;
  if (options.fixedStrideAnchor && !allowBelowTrigger) {
    var stride = Math.max(1, options.triggerTurns - options.maxRetainedTurns);
    strideEpoch = Math.max(1, Math.floor((segTurns - options.maxRetainedTurns) / stride));
    var targetFoldTurns = strideEpoch * stride;
    var prefixTurns = 0;
    var anchor = segStart;
    for (i = segStart; i < segEnd; i++) {
      if (flags[i] && (i === segStart || !flags[i - 1])) prefixTurns++;
      if (prefixTurns >= targetFoldTurns && !(flags[i] && (i + 1 < segEnd && flags[i + 1]))) {
        anchor = i + 1;
        break;
      }
    }
    // Walk forward deterministically using only items <= anchor so appending later turns keeps cut byte-identical.
    while (anchor < segEnd && (!safe[anchor] || (flags[anchor - 1] && flags[anchor]))) anchor++;
    if (anchor > segStart && anchor < segEnd && suffixTurns[anchor] > 0 && suffixTurns[anchor] < options.triggerTurns) {
      cut = anchor;
    }
  }
  if (cut === segStart) {
    while (cut < segEnd && suffixTurns[cut] > options.maxRetainedTurns) cut++;
    // Move back to a safe edge rather than orphaning a call/output or dividing one
    // contiguous model response. This may retain a few extra complete tool turns.
    while (cut > segStart && (!safe[cut] || (flags[cut - 1] && flags[cut]))) cut--;
  }
  if (cut <= segStart || cut >= segEnd || suffixTurns[cut] >= options.triggerTurns) {
    return null;
  }
  return { cut: cut, afterTurns: suffixTurns[cut], strideEpoch: strideEpoch };
}

function buildSafetyRange(input, rangeStart, rangeEnd, barrierMap) {
  var callTypes = Object.create(null);
  var callStart = Object.create(null);
  var callLastOut = Object.create(null);
  var callIds = [];
  var safe = [];
  var flags = [];
  for (var i = rangeStart; i < rangeEnd; i++) {
    if (barrierMap && barrierMap[i]) {
      flags[i] = false;
      continue;
    }
    var item = input[i];
    if (!validItem(item)) {
      return { error: inspectInvalidItem(item) || 'invalid_item', index: i };
    }
    flags[i] = model(item);
    if (own(PAIR_CALLS, item.type)) {
      var id = callId(item, false);
      if (own(callTypes, id)) return { error: 'duplicate_call_id', index: i };
      callTypes[id] = item.type;
      callStart[id] = i;
      callIds.push(id);
    } else if (own(CALL_OUTPUTS, item.type)) {
      var outputId = callId(item, true);
      if (!own(callTypes, outputId) || callTypes[outputId] !== CALL_OUTPUTS[item.type]) {
        return { error: 'orphan_output', index: i };
      }
      // Async tools (e.g. Codex background exec cells) may emit multiple outputs for the same call_id.
      callLastOut[outputId] = i;
    }
  }
  var delta = [];
  for (i = 0; i < callIds.length; i++) {
    var cid = callIds[i];
    var openAt = callStart[cid] + 1;
    if (openAt <= rangeEnd) delta[openAt] = (delta[openAt] || 0) + 1;
    if (own(callLastOut, cid)) {
      var closeAt = callLastOut[cid] + 1;
      if (closeAt <= rangeEnd) delta[closeAt] = (delta[closeAt] || 0) - 1;
    }
  }
  var activeCalls = 0;
  for (i = rangeStart; i <= rangeEnd; i++) {
    if (delta[i]) activeCalls += delta[i];
    safe[i] = activeCalls === 0;
  }
  return { error: null, flags: flags, safe: safe };
}

function foldResponsesInputWithMeta(input, rawOptions) {
  if (!Array.isArray(input)) return { folded: null, skipReason: 'non_array' };
  var options = normalizeConfig(rawOptions);
  var compactionStart = 0;
  for (var i = 0; i < input.length; i++) {
    if (object(input[i]) && input[i].type === 'compaction') {
      compactionStart = i + 1;
    }
  }
  var barrierIndices = [];
  var barrierMap = Object.create(null);
  var start = compactionStart;
  for (i = compactionStart; i < input.length; i++) {
    var isHardBarrier = object(input[i]) && (
      isCheckpoint(input[i])
      || (protectedBarrier(input[i]) && !(options.crossNoticeDeveloperBarriers && isNoticeDeveloper(input[i])))
    );
    if (isHardBarrier) {
      barrierIndices.push(i);
      barrierMap[i] = true;
      start = i + 1;
    }
  }
  var barriers = barrierIndices.length + (compactionStart > 0 ? 1 : 0);
  var priorCheckpoints = 0;
  for (i = 0; i < input.length; i++) {
    if (isCheckpoint(input[i])) priorCheckpoints++;
  }
  var before = countModelTurns(input, start);
  var totalPostCompaction = countModelTurns(input, compactionStart);
  var totalTurns = countModelTurns(input, 0);
  if (totalPostCompaction < options.triggerTurns) {
    if (totalTurns >= options.triggerTurns) {
      return { folded: null, skipReason: 'barrier_reset', gap: before, total: totalTurns, barriers: barriers };
    }
    return { folded: null, skipReason: 'below', gap: before, total: totalTurns, barriers: barriers };
  }

  var preBarrierTurns = totalPostCompaction - before;
  var needMultiSegment = preBarrierTurns > 0 && (before < options.triggerTurns || options.fixedStrideAnchor);

  if (!needMultiSegment && before >= options.triggerTurns) {
    var tailSafety = buildSafetyRange(input, start, input.length, null);
    if (tailSafety.error) {
      return { folded: null, skipReason: tailSafety.error, index: tailSafety.index, gap: before, total: totalTurns };
    }
    var tailPick = selectTailCut(start, input.length, before, tailSafety.flags, tailSafety.safe, options, false);
    if (!tailPick) {
      return { folded: null, skipReason: 'no_safe_cut', gap: before, total: totalTurns };
    }
    if (preBarrierTurns === 0 || preBarrierTurns + tailPick.afterTurns < options.triggerTurns) {
      var foldedItems = input.slice(start, tailPick.cut);
      if (countModelTurns(foldedItems) === 0) {
        return { folded: null, skipReason: 'empty_fold', gap: before, total: totalTurns };
      }
      var built = checkpoint(foldedItems, options);
      return {
        folded: {
          input: input.slice(0, start).concat([built.item], input.slice(tailPick.cut)),
          beforeTurns: before,
          afterTurns: tailPick.afterTurns,
          retainedTurns: tailPick.afterTurns,
          foldedItems: tailPick.cut - start,
          encStrippedBytes: built.encStrippedBytes,
          epoch: priorCheckpoints + tailPick.strideEpoch,
        },
        skipReason: null,
      };
    }
    needMultiSegment = true;
  }

  if (!options.foldPreBarrierSegments) {
    return { folded: null, skipReason: 'barrier_reset', gap: before, total: totalTurns, barriers: barriers };
  }

  // Barrier-preserving multi-segment fold: keep every system/developer/additional_tools/checkpoint
  // barrier verbatim in place, while folding completed turns in pre-barrier segments so a mid-session
  // developer message (e.g. <model_switch>, <tools>, <permissions instructions>) never traps prior turns.
  var segments = [];
  var segCursor = compactionStart;
  for (i = 0; i < barrierIndices.length; i++) {
    var bIdx = barrierIndices[i];
    segments.push({ start: segCursor, end: bIdx, turns: countModelTurnsRange(input, segCursor, bIdx) });
    segCursor = bIdx + 1;
  }
  segments.push({ start: segCursor, end: input.length, turns: countModelTurnsRange(input, segCursor, input.length) });

  var firstNonEmpty = -1;
  for (i = 0; i < segments.length; i++) {
    if (segments[i].turns > 0) {
      firstNonEmpty = i;
      break;
    }
  }
  if (firstNonEmpty === -1) {
    return { folded: null, skipReason: 'empty_fold', gap: before, total: totalTurns };
  }

  var activeFloor = segments[firstNonEmpty].start;
  var globalSafety = buildSafetyRange(input, activeFloor, input.length, barrierMap);
  if (globalSafety.error) {
    return { folded: null, skipReason: globalSafety.error, index: globalSafety.index, gap: before, total: totalTurns };
  }

  var tailIdx = segments.length - 1;
  var tailSeg = segments[tailIdx];
  var segmentCuts = Object.create(null);
  var tailStrideEpoch = 1;
  var remainingTotal = totalPostCompaction;
  if (tailSeg.turns >= options.triggerTurns) {
    var multiTailPick = selectTailCut(tailSeg.start, tailSeg.end, tailSeg.turns, globalSafety.flags, globalSafety.safe, options, false);
    if (multiTailPick) {
      segmentCuts[tailIdx] = multiTailPick.cut;
      tailStrideEpoch = multiTailPick.strideEpoch;
      remainingTotal -= (tailSeg.turns - multiTailPick.afterTurns);
    }
  }

  var foldedSegments = 0;
  for (i = firstNonEmpty; i < tailIdx; i++) {
    if (!options.fixedStrideAnchor && remainingTotal < options.triggerTurns) break;
    var seg = segments[i];
    if (seg.turns <= 0) continue;
    var segCut = seg.end;
    while (segCut > seg.start && (!globalSafety.safe[segCut] || (globalSafety.flags[segCut - 1] && globalSafety.flags[segCut]))) {
      segCut--;
    }
    if (segCut <= seg.start) continue;
    var segFoldedTurns = countModelTurnsRange(input, seg.start, segCut);
    if (segFoldedTurns <= 0) continue;
    segmentCuts[i] = segCut;
    remainingTotal -= segFoldedTurns;
    foldedSegments++;
  }

  // If un-cuttable cross-barrier open calls left remainingTotal >= triggerTurns, also fold the tail down.
  if (remainingTotal >= options.triggerTurns && !own(segmentCuts, tailIdx) && tailSeg.turns > options.maxRetainedTurns) {
    var fallbackTailPick = selectTailCut(tailSeg.start, tailSeg.end, tailSeg.turns, globalSafety.flags, globalSafety.safe, options, true);
    if (fallbackTailPick) {
      var tailReduction = tailSeg.turns - fallbackTailPick.afterTurns;
      if (tailReduction > 0) {
        segmentCuts[tailIdx] = fallbackTailPick.cut;
        remainingTotal -= tailReduction;
      }
    }
  }

  var cutKeys = Object.keys(segmentCuts);
  if (cutKeys.length === 0 || remainingTotal >= options.triggerTurns) {
    return { folded: null, skipReason: 'no_safe_cut', gap: before, total: totalTurns };
  }

  var newInput = input.slice(0, activeFloor);
  var foldedItemsTotal = 0;
  var encStrippedTotal = 0;
  for (i = firstNonEmpty; i < segments.length; i++) {
    var curSeg = segments[i];
    if (own(segmentCuts, i)) {
      var cutAt = segmentCuts[i];
      var sliceToFold = input.slice(curSeg.start, cutAt);
      var builtSeg = checkpoint(sliceToFold, options);
      newInput.push(builtSeg.item);
      foldedItemsTotal += sliceToFold.length;
      encStrippedTotal += builtSeg.encStrippedBytes;
      for (var r = cutAt; r < curSeg.end; r++) newInput.push(input[r]);
    } else {
      for (var k = curSeg.start; k < curSeg.end; k++) newInput.push(input[k]);
    }
    if (i < tailIdx) {
      newInput.push(input[curSeg.end]);
    }
  }

  if (foldedItemsTotal === 0) {
    return { folded: null, skipReason: 'empty_fold', gap: before, total: totalTurns };
  }

  return {
    folded: {
      input: newInput,
      beforeTurns: totalPostCompaction,
      afterTurns: remainingTotal,
      retainedTurns: remainingTotal,
      foldedItems: foldedItemsTotal,
      encStrippedBytes: encStrippedTotal,
      epoch: priorCheckpoints + Math.max(tailStrideEpoch, foldedSegments),
    },
    skipReason: null,
  };
}

/**
 * Fold a complete Responses input prefix, leaving a tool-pair-safe recent tail.
 * The latest compaction and latest system/developer message are hard barriers.
 * Unknown items/blocks or orphan outputs make the request ineligible to fold.
 * No provider-specific cumulative-call limit can be proven reset by this operation.
 */
export function foldResponsesInput(input, rawOptions) {
  return foldResponsesInputWithMeta(input, rawOptions).folded;
}

function cacheIdentity(key, epoch) {
  // A deterministic, bounded cache label. This is not a security primitive.
  var a = 2166136261;
  var b = 2246822519;
  for (var i = 0; i < key.length; i++) {
    a = Math.imul(a ^ key.charCodeAt(i), 16777619) >>> 0;
    b = Math.imul(b ^ key.charCodeAt(i), 3266489917) >>> 0;
  }
  return 'pirten-continuation-' + ('00000000' + a.toString(16)).slice(-8) + ('00000000' + b.toString(16)).slice(-8) + '-' + epoch;
}

/** Magpie onProvider: return undefined to keep the original outbound body. */
export function onProvider(body, ctx) {
  try {
    var options = normalizeConfig(ctx && ctx.options);
    if (!options.enabled || !object(ctx) || ctx.protocol !== 'responses') return undefined;
    if (typeof ctx.path === 'string' && /\/compact\/?($|\?)/.test(ctx.path)) return undefined;
    if (!object(ctx.provider) || options.providerIds.indexOf(ctx.provider.id) === -1) return undefined;
    if (!object(body) || !Array.isArray(body.input)) return undefined;
    var outcome = foldResponsesInputWithMeta(body.input, options);
    var folded = outcome.folded;
    if (!folded) {
      if (outcome.skipReason && outcome.skipReason !== 'below') {
        var extra = '';
        if (typeof outcome.gap === 'number') extra += ' gap=' + outcome.gap;
        if (typeof outcome.total === 'number') extra += ' total=' + outcome.total;
        if (typeof outcome.barriers === 'number') extra += ' barriers=' + outcome.barriers;
        if (typeof outcome.index === 'number') extra += ' idx=' + outcome.index;
        safeLog('[pirten-fold] skip=' + outcome.skipReason + extra);
      }
      if (options.stripContinuationFields && (own(body, 'previous_response_id') || own(body, 'conversation'))) {
        var stripped = clone(body);
        delete stripped.previous_response_id;
        delete stripped.conversation;
        return stripped;
      }
      return undefined;
    }
    safeLog('[pirten-fold] folded ' + folded.beforeTurns + ' -> ' + folded.afterTurns + ' items=' + folded.foldedItems + ' enc_stripped=' + (folded.encStrippedBytes || 0) + ' epoch=' + folded.epoch);
    var result = clone(body);
    result.input = folded.input;
    delete result.previous_response_id;
    delete result.conversation;
    if (options.rotatePromptCacheKey && typeof body.prompt_cache_key === 'string') {
      result.prompt_cache_key = cacheIdentity(body.prompt_cache_key, folded.epoch);
    }
    return result;
  } catch (error) {
    safeLog('[pirten-fold] error=' + String(error && error.name ? error.name : 'unknown'));
    return undefined;
  }
}
