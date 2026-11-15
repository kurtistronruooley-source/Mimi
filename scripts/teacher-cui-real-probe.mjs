// Opt-in bounded real-provider check. No keys, endpoints, provider messages or
// recognized/translated content are printed. Test WAV must be non-sensitive.
import { readFileSync, writeFileSync } from 'node:fs';
import { createDecipheriv, createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { withLoggedInClients } from './teacher-cui-concurrency-accounts.mjs';
const envelope = JSON.parse(readFileSync('.private/teacher-cui.bundle.json'));
const encrypted = Buffer.from(envelope.ciphertext, 'base64');
const decipher = createDecipheriv('aes-256-gcm', Buffer.from(envelope.key, 'base64'), Buffer.from(envelope.nonce, 'base64'));
decipher.setAAD(Buffer.from('local.teachercui.translate.dpapi.v1'));
decipher.setAuthTag(encrypted.subarray(-16));
const plain = Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]);
const credentials = JSON.parse(plain); plain.fill(0);
function readSpeech(filename) {
const wav = readFileSync(filename);
if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Expected RIFF WAVE');
let offset = 12, pcm, validFormat = false;
while (offset + 8 <= wav.length) {
  const length = wav.readUInt32LE(offset + 4);
  if (offset + 8 + length > wav.length) throw new Error('Truncated test WAV');
  const type = wav.toString('ascii', offset, offset + 4);
  if (type === 'fmt ' && length >= 16) validFormat = wav.readUInt16LE(offset + 8) === 1 && wav.readUInt16LE(offset + 10) === 1 && wav.readUInt32LE(offset + 12) === 16000 && wav.readUInt16LE(offset + 22) === 16;
  if (type === 'data') pcm = wav.subarray(offset + 8, offset + 8 + length);
  offset += 8 + length + (length % 2);
}
if (!validFormat || !pcm?.length || pcm.length % 2 || pcm.length > 32000 * 12) throw new Error('Expected bounded 16kHz mono PCM16 test speech');
return pcm;
}
function speechMetadata(pcm) {
  let peak = 0, sumSquares = 0, firstSpeechMs = null, speechEndMs = null;
  for (let offset = 0; offset < pcm.length; offset += 640) {
    const end = Math.min(pcm.length, offset + 640);
    let frameSquares = 0;
    for (let i = offset; i < end; i += 2) {
      const value = pcm.readInt16LE(i); peak = Math.max(peak, Math.abs(value)); frameSquares += value * value;
    }
    sumSquares += frameSquares;
    // Approximate speech boundary only; not service VAD or a semantic reference.
    if (Math.sqrt(frameSquares / ((end - offset) / 2)) > 300) { firstSpeechMs ??= offset / 32; speechEndMs = end / 32; }
  }
  if (firstSpeechMs === null) throw new Error('Test sample contains no usable speech energy');
  return { pcmBytes: pcm.length, audioMs: pcm.length / 32, peak, rms: Math.round(Math.sqrt(sumSquares / (pcm.length / 2))), firstSpeechMs, speechEndMs, speechBoundaryMethod: '20ms RMS > 300 PCM16 units (approximate)', pcmSha256: createHash('sha256').update(pcm).digest('hex') };
}
const url = `wss://${credentials.workspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-livetranslate-flash-realtime`;
async function probe(source, targetLanguage) {
  const pcm = readSpeech(source === 'microphone-synthetic-protocol' ? '.private/test-speech-zh.wav' : '.private/test-speech.wav');
  return await new Promise(resolve => {
    const startedAt = performance.now();
    let firstAudioAt;
    const result = { source, targetLanguage, syntheticAudio: true, connected: false, sessionUpdated: false, sentBytes: 0, sourceEvents: 0, translationEvents: 0, firstSourceMs: null, firstTranslationMs: null, durationMs: null, status: 'timeout' };
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${credentials.apiKey}` }, handshakeTimeout: 12000 });
    let sending = false, done = false;
    const finish = status => {
      if (done) return; done = true; clearTimeout(deadline); result.status = status;
      result.durationMs = Math.round(performance.now() - startedAt);
      ws.terminate(); resolve(result);
    };
    const deadline = setTimeout(() => finish(result.translationEvents > 0 ? 'passed' : 'no_translation'), 26000);
    ws.on('open', () => {
      result.connected = true;
      ws.send(JSON.stringify({ event_id: randomUUID(), type: 'session.update', session: { output_modalities: ['text'], translation: { language: targetLanguage } } }));
    });
    ws.on('unexpected-response', (_request, response) => { response.resume(); finish(`http_${response.statusCode}`); });
    ws.on('error', error => finish(['ENOTFOUND','ECONNREFUSED','ETIMEDOUT','ECONNRESET'].includes(error.code) ? error.code : 'connection_failed'));
    ws.on('message', async raw => {
      let event; try { event = JSON.parse(raw.toString()); } catch { return; }
      const type = event.type ?? '';
      if (type === 'error') { finish('provider_rejected'); return; }
      if (/transcription|input_audio.*text/.test(type)) {
        result.sourceEvents++;
        if (firstAudioAt !== undefined && result.firstSourceMs === null) result.firstSourceMs = Math.round(performance.now() - firstAudioAt);
      }
      if (/response.*(?:text|transcript).*(?:delta|done)|translation.*(?:delta|completed|done)/.test(type)) {
        result.translationEvents++;
        if (firstAudioAt !== undefined && result.firstTranslationMs === null) result.firstTranslationMs = Math.round(performance.now() - firstAudioAt);
      }
      if (type === 'session.updated' && !sending) {
        sending = true; result.sessionUpdated = true;
        firstAudioAt = performance.now();
        for (let start = 0; start < pcm.length && !done; start += 3200) {
          const chunk = pcm.subarray(start, start + 3200);
          ws.send(JSON.stringify({ event_id: randomUUID(), type: 'input_audio_buffer.append', audio: chunk.toString('base64') }));
          result.sentBytes += chunk.length;
          await new Promise(r => setTimeout(r, 100));
        }
        if (!done) ws.send(JSON.stringify({event_id: randomUUID(), type:'session.finish'}));
      }
      if (type === 'session.finished') finish(result.translationEvents > 0 ? 'passed' : 'no_translation');
    });
    ws.on('close', () => finish(result.translationEvents > 0 ? 'passed' : 'closed_without_translation'));
  });
}
// Explicitly authorized single/dual comparison. This bypasses capture, AEC,
// native reduction and rendering: its timings are provider-boundary evidence.
// Default comparison: six sessions / two concurrent. Explicit --compare-five:
// twelve sessions / five concurrent, same Chinese input/English target. Explicit
// --repeat-five-clients: five real logins, five rounds of five, at most25 sockets
// and261.875s input,15s inter-round gap. No retries within a round.
// --twenty-clients: exactly one round,20 logins/streams,209.5s maximum input.
async function compareConcurrency(fiveWay = false, repeated = false, clients = null, twenty = false, keyPool = null) {
  const samples = {
    microphone: readSpeech('.private/test-speech-zh.wav'),
    system: readSpeech('.private/test-speech.wav'),
  };
  const epoch = performance.now();
  const sampleMetadata = Object.fromEntries(Object.entries(samples).map(([source, pcm]) => [source, speechMetadata(pcm)]));
  let openConnections = 0, maxOpenConnections = 0;
  function classifyProviderError(event) {
    const value = `${event.error?.code ?? event.code ?? ''} ${event.error?.message ?? event.message ?? ''}`;
    if (/concurr|parallel|simultaneous|并发/i.test(value)) return 'concurrency_limit';
    if (/quota|balance|credit|payment|arrear|额度|余额/i.test(value)) return 'quota_or_balance';
    if (/rate.?limit|too.?many|throttl|限流/i.test(value)) return 'rate_limit';
    if (/auth|api.?key|unauthorized|forbidden/i.test(value)) return 'authentication';
    return 'provider_rejected';
  }
  function lane(caseId, source, laneIndex) {
    const provider = keyPool ? keyPool[(laneIndex - 1) % keyPool.length] : credentials;
    const laneUrl = keyPool ? `wss://${provider.workspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-livetranslate-flash-realtime` : url;
    const pcm = samples[source];
    const targetLanguage = source === 'microphone' ? 'en' : 'zh';
    const connectedAt = performance.now();
    const result = { caseId, source, laneIndex, keyLabel: keyPool ? provider.label : 'current', targetLanguage, syntheticAudio: true,
      connected: false, sessionUpdated: false, connectMs: null, readyMs: null,
      sentBytes: 0, audioMs: pcm.length / 32, sourceEvents: 0, translationEvents: 0,
      firstSourceMs: null, firstTranslationMs: null, firstSourceFinalMs: null,
      firstTranslationDoneMs: null, lastTranslationDoneMs: null, firstTranslationAfterSpeechStartMs: null, finalAfterAudioEndMs: null, finalAfterSpeechEndMs: null,
      sendStartMsFromRun: null, lastSendMsFromRun: null, finishedMsFromRun: null,
      maxSendLagMs: 0, maxBufferedBytes: 0, maxSendCallbackMs: 0, httpStatus: null, errorCategory: null, closeCode: null, status: 'pending',
      sourceTimelineMs: [], translationTimelineMs: [] };
    let resolveReady, resolveDone, firstAudioAt, closed = false, sending = false, countedOpen = false;
    const ready = new Promise(resolve => { resolveReady = resolve; });
    const done = new Promise(resolve => { resolveDone = resolve; });
    const ws = new WebSocket(laneUrl, { headers: { Authorization: `Bearer ${provider.apiKey}` }, handshakeTimeout: 12000 });
    const finish = status => {
      if (closed) return;
      closed = true; clearTimeout(deadline);
      result.status = status;
      result.finishedMsFromRun = Math.round(performance.now() - epoch);
      if (countedOpen) { openConnections--; countedOpen = false; }
      if (result.firstTranslationMs !== null) result.firstTranslationAfterSpeechStartMs = result.firstTranslationMs - sampleMetadata[source].firstSpeechMs;
      if (result.lastTranslationDoneMs !== null) {
        result.finalAfterAudioEndMs = Math.round(result.lastTranslationDoneMs - result.audioMs);
        result.finalAfterSpeechEndMs = Math.round(result.lastTranslationDoneMs - sampleMetadata[source].speechEndMs);
      }
      resolveReady(false); ws.terminate(); resolveDone(result);
    };
    const deadline = setTimeout(() => finish('timeout'), 26000);
    const send = payload => new Promise((resolve, reject) => {
      if (closed || ws.readyState !== WebSocket.OPEN) { reject(new Error('closed')); return; }
      const sendAt = performance.now();
      ws.send(JSON.stringify({ event_id: randomUUID(), ...payload }), error => {
        result.maxSendCallbackMs = Math.max(result.maxSendCallbackMs, Math.round(performance.now() - sendAt));
        if (error) reject(new Error('send_failed')); else resolve();
      });
      result.maxBufferedBytes = Math.max(result.maxBufferedBytes, ws.bufferedAmount);
    });
    ws.on('open', () => {
      countedOpen = true; openConnections++; maxOpenConnections = Math.max(maxOpenConnections, openConnections);
      result.connected = true; result.connectMs = Math.round(performance.now() - connectedAt);
      void send({ type: 'session.update', session: { output_modalities: ['text'], translation: { language: targetLanguage } } })
        .catch(() => finish('send_failed'));
    });
    ws.on('unexpected-response', (_request, response) => {
      result.httpStatus = response.statusCode;
      result.errorCategory = response.statusCode === 429 ? 'rate_limit' :
        [401, 403].includes(response.statusCode) ? 'authentication' : 'http_rejected';
      response.resume(); finish('http_rejected');
    });
    ws.on('error', () => finish('connection_failed'));
    ws.on('close', (code, reason) => {
      result.closeCode = code;
      // Classify in memory only; never retain a raw close reason/provider text.
      if (!closed && reason.length) {
        const category = classifyProviderError({ message: reason.toString() });
        if (category !== 'provider_rejected') result.errorCategory = category;
      }
      finish('closed_without_session_finished');
    });
    ws.on('message', raw => {
      let event; try { event = JSON.parse(raw.toString()); } catch { finish('invalid_json'); return; }
      const type = event.type;
      if (type === 'error' || type === 'conversation.item.input_audio_transcription.failed') {
        result.errorCategory = classifyProviderError(event); finish('provider_rejected'); return;
      }
      if (type === 'session.updated') {
        result.sessionUpdated = true; result.readyMs = Math.round(performance.now() - connectedAt);
        resolveReady(true);
      }
      if (firstAudioAt !== undefined) {
        const elapsed = Math.round(performance.now() - firstAudioAt);
        const hasText = [event.delta, event.text, event.transcript].some(value => typeof value === 'string' && value.trim().length > 0);
        if (/^conversation\.item\.input_audio_transcription\.(delta|text|completed)$/.test(type) && hasText) {
          result.sourceEvents++; result.firstSourceMs ??= elapsed;
          if (result.sourceTimelineMs.length < 64) result.sourceTimelineMs.push(elapsed);
          if (type.endsWith('.completed')) result.firstSourceFinalMs ??= elapsed;
        }
        if (/^response\.(text|audio_transcript)\.(delta|text|done)$/.test(type) && hasText) {
          result.translationEvents++; result.firstTranslationMs ??= elapsed;
          if (result.translationTimelineMs.length < 64) result.translationTimelineMs.push(elapsed);
          if (type.endsWith('.done')) { result.firstTranslationDoneMs ??= elapsed; result.lastTranslationDoneMs = elapsed; }
        }
      }
      if (type === 'session.finished') finish(result.translationEvents > 0 ? 'passed' : 'no_translation');
    });
    return { ready, done, cancel: () => finish('peer_setup_failed'), begin() {
      if (sending || closed) return;
      sending = true; firstAudioAt = performance.now();
      result.sendStartMsFromRun = Math.round(firstAudioAt - epoch);
      void (async () => {
        for (let offset = 0; offset < pcm.length && !closed; offset += 3200) {
          const due = firstAudioAt + offset / 32;
          const waitMs = due - performance.now();
          if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
          if (closed) return;
          result.maxSendLagMs = Math.max(result.maxSendLagMs, Math.round(performance.now() - due));
          const chunk = pcm.subarray(offset, offset + 3200);
          await send({ type: 'input_audio_buffer.append', audio: chunk.toString('base64') });
          result.sentBytes += chunk.length; result.lastSendMsFromRun = Math.round(performance.now() - epoch);
        }
        // Preserve the final packet's actual realtime duration before Finish.
        const tailMs = firstAudioAt + pcm.length / 32 - performance.now();
        if (tailMs > 0) await new Promise(resolve => setTimeout(resolve, tailMs));
        if (!closed) await send({ type: 'session.finish' });
      })().catch(() => finish('send_failed'));
    } };
  }
  const report = { schemaVersion: 2, model: 'qwen3.8-livetranslate-flash-realtime',
    region: 'Beijing', createdAt: new Date().toISOString(),
    captureAndAecBypassed: true, keySource: keyPool ? 'previous user-authorized key and current sealed bundle, memory only' : 'current sealed client bundle, same key for all connections',
    maxConcurrent: twenty ? 20 : fiveWay ? 5 : 2, maxSessions: twenty ? 20 : repeated ? 25 : fiveWay ? 12 : 6, retries: 0,
    rounds: twenty ? 1 : repeated ? 5 : null, interRoundDelayMs: repeated ? 15000 : 0,
    authorizationClients: clients?.report ?? null,
    samples: Object.entries(sampleMetadata).filter(([source]) => !fiveWay || source === 'microphone').map(([source, metadata]) => ({ source, ...metadata })),
    groups: [], observedMaxOpenConnections: 0, results: [] };
  const cases = twenty ? [['twenty-1', Array(clients.count).fill('microphone')]] : repeated ? Array.from({ length: 5 }, (_, index) => [`repeat-five-${index + 1}`, Array(5).fill('microphone')]) : fiveWay ? [
    ['single-1', ['microphone']], ['five-1', Array(5).fill('microphone')],
    ['five-2', Array(5).fill('microphone')], ['single-2', ['microphone']],
  ] : [
    ['single-1', ['microphone']], ['dual-1', ['system', 'microphone']],
    ['dual-2', ['system', 'microphone']], ['single-2', ['microphone']],
  ];
  for (const [caseId, sources] of cases) {
    if (clients && !await clients.heartbeat(true)) { process.exitCode = 1; report.groups.push({ caseId, status: 'authorization_failed_no_audio' }); break; }
    const lanes = sources.map((source, index) => lane(caseId, source, index + 1));
    const ready = await Promise.all(lanes.map(item => item.ready));
    if (twenty) lanes.forEach((item, index) => ready[index] ? item.begin() : item.cancel());
    else if (ready.every(Boolean)) lanes.forEach(item => item.begin());
    else lanes.forEach(item => item.cancel());
    const results = await Promise.all(lanes.map(item => item.done));
    report.results.push(...results);
    const starts = results.map(item => item.sendStartMsFromRun).filter(value => value !== null);
    report.groups.push({ caseId, connections: sources.length, readyConnections: ready.filter(Boolean).length, sendStartSkewMs: starts.length ? Math.max(...starts) - Math.min(...starts) : null });
    results.forEach(result => console.log(JSON.stringify(result)));
    if (clients && !await clients.heartbeat(false)) { process.exitCode = 1; break; }
    // Ordinary comparison stops at first failure. Repeated mode uses only its
    // five predeclared rounds, never replaces failed slots; auth/quota stops it.
    if (results.some(result => result.status !== 'passed')) {
      process.exitCode = 1;
      if (!repeated || results.some(result => ['authentication', 'quota_or_balance'].includes(result.errorCategory))) break;
    }
    if (repeated && caseId !== cases.at(-1)[0]) await new Promise(resolve => setTimeout(resolve, 15000));
  }
  report.observedMaxOpenConnections = maxOpenConnections;
  const reportPath = keyPool ? `.private/teacher-cui-two-key-concurrency-${Date.now()}.json` : twenty ? `.private/teacher-cui-twenty-concurrency-${Date.now()}.json` : fiveWay ? `.private/teacher-cui-five-concurrency-${Date.now()}.json` : '.private/teacher-cui-concurrency-latest.json';
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ reportPath, observedMaxOpenConnections: maxOpenConnections, attemptedSessions: report.results.length, passedSessions: report.results.filter(result => result.status === 'passed').length, retries: 0 }));
  return reportPath;
}
export async function runTwoKeyClients(previousApiKey) {
  if (typeof previousApiKey !== 'string' || !/^sk-[A-Za-z0-9._-]+$/.test(previousApiKey) || previousApiKey === credentials.apiKey) throw new Error('two_distinct_keys_required');
  const keyPool = [{ apiKey: previousApiKey, workspaceId: credentials.workspaceId, label: 'previous' }, { ...credentials, label: 'current' }];
  let reportPath, clientReport;
  try {
    await withLoggedInClients(20, async clients => {
      clientReport = clients.report;
      reportPath = await compareConcurrency(true, false, clients, true, keyPool);
    }, { allowPartial: true });
    if (reportPath) {
      const report = JSON.parse(readFileSync(reportPath, 'utf8'));
      report.authorizationClients = clientReport;
      writeFileSync(reportPath, JSON.stringify(report, null, 2));
    }
    return reportPath;
  } finally { keyPool.forEach(value => { value.apiKey = ''; }); previousApiKey = ''; }
}

// Importing for an in-process private credential must never start paid probes.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
if (process.argv.includes('--two-key-stdin')) {
  // Private operator input through stdin, never command arguments or a file.
  let previousKey = '';
  for await (const chunk of process.stdin) {
    previousKey += chunk;
    if (previousKey.length > 512) throw new Error('invalid_private_input_size');
  }
  try { await runTwoKeyClients(previousKey.trim()); } finally { previousKey = ''; }
} else if (process.argv.includes('--repeat-five-clients') || process.argv.includes('--twenty-clients')) {
  const twenty = process.argv.includes('--twenty-clients');
  let reportPath, clientReport;
  await withLoggedInClients(twenty ? 20 : 5, async clients => {
    // The provider report is written before cleanup; append the final safe client
    // metadata afterward without persisting any passwords/tokens.
    reportPath = await compareConcurrency(true, !twenty, clients, twenty);
    clientReport = clients.report;
  }, { allowPartial: twenty });
  if (reportPath) {
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    report.authorizationClients = clientReport;
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
  }
} else if (process.argv.includes('--inspect-five')) {
  console.log(JSON.stringify({ sample: 'microphone', ...speechMetadata(readSpeech('.private/test-speech-zh.wav')), maxConcurrent: 5, maxSessions: 12, maxAudioSeconds: readSpeech('.private/test-speech-zh.wav').length / 32000 * 12, networkCalls: 0 }));
} else if (process.argv.includes('--compare-five')) {
  await compareConcurrency(true);
} else if (process.argv.includes('--compare-concurrency')) {
  await compareConcurrency();
} else {
  for (const [source, target] of [['system-protocol', 'zh'], ['microphone-synthetic-protocol', 'en']]) {
    const result = await probe(source, target); console.log(JSON.stringify(result));
    if (result.status !== 'passed') { process.exitCode = 1; break; }
  }
}
}
