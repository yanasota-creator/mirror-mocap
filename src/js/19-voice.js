/* ================================================================
   Voice changer: pitch, a few voice types, hear yourself, send to a virtual audio cable, into recordings
   Everything runs on this PC (Web Audio); the voice is not sent anywhere.
   ================================================================ */
// Pitch shifting in an AudioWorklet: the voice is written into a ring buffer and read back by two taps whose delay
// slides at (1 - ratio) samples per sample; the taps are half a window apart and cross-faded (equal power),
// so each one fades out just as it jumps. About one window (45 ms) of delay.
const VOICE_WORKLET = `
class PitchShifter extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: 'ratio', defaultValue: 1, minValue: 0.25, maxValue: 4 }, { name: 'ring', defaultValue: 0, minValue: 0, maxValue: 400 }]; }
  constructor() {
    super();
    this.N = 16384; this.buf = new Float32Array(this.N); this.w = 0;
    this.W = Math.round(sampleRate * 0.045); this.phase = 0; this.t = 0;
  }
  read(d) {
    let p = this.w - 1 - d; p -= Math.floor(p / this.N) * this.N;
    const i = Math.floor(p), f = p - i, a = this.buf[i], b = this.buf[(i + 1) % this.N];
    return a + (b - a) * f;
  }
  process(inputs, outputs, params) {
    const inp = inputs[0], out = outputs[0][0];
    if (!out) return true;
    const ratio = params.ratio[0], ring = params.ring[0], W = this.W, step = (1 - ratio) / W;
    for (let n = 0; n < out.length; n++) {
      let x = 0;
      for (let c = 0; c < inp.length; c++) x += inp[c][n];
      if (inp.length) x /= inp.length;
      this.buf[this.w] = x; this.w = (this.w + 1) % this.N;
      let y = x;
      if (Math.abs(ratio - 1) > 1e-3) {
        this.phase += step; this.phase -= Math.floor(this.phase);
        const p2 = (this.phase + 0.5) % 1;
        y = this.read(this.phase * W) * Math.sin(Math.PI * this.phase) + this.read(p2 * W) * Math.sin(Math.PI * p2);
      }
      if (ring > 0) { y *= Math.sin(2 * Math.PI * ring * this.t / sampleRate) * 1.6; this.t = (this.t + 1) % (sampleRate * 10); }
      out[n] = y;
    }
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);
    return true;
  }
}
registerProcessor('pitch-shifter', PitchShifter);
`;
// pitch: semitones; eq: a shelf that brightens or deepens; band: telephone; ring: robot (Hz); echo: delay (s)
const VOICE_PRESETS = {
  girl: { label: '女の子風', pitch: 5, eq: ['highshelf', 3000, 4] },
  boy: { label: '男性風', pitch: -4, eq: ['lowshelf', 250, 4] },
  kid: { label: '子ども', pitch: 8, eq: ['highshelf', 4000, 3] },
  low: { label: '低い声（ボス）', pitch: -8, eq: ['lowshelf', 150, 5] },
  robot: { label: 'ロボット', pitch: 0, ring: 70 },
  phone: { label: '電話', pitch: 0, band: true },
  echo: { label: 'エコー', pitch: 0, echo: 0.22 },
  custom: { label: '高さだけ（下のスライダー）' },
};
const voice = { on: false, ctx: null, stream: null, ownStream: false, src: null, node: null, eq: null, hp: null, lp: null,
  delay: null, fb: null, wet: null, vol: null, monitor: null, dest: null, sendEl: null, ready: null };

function voiceStatus(text, cls = '') { const el = $('#voiceStatus'); el.textContent = text; el.className = 'status ' + cls; }
async function startVoice() {
  if (voice.on) return true;
  try {
    // the lip-sync microphone is shared when it is on; otherwise the voice changer asks for its own
    if (mic.stream) { voice.stream = mic.stream; voice.ownStream = false; }
    else { voice.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); voice.ownStream = true; }
    const ctx = voice.ctx = new AudioContext({ latencyHint: 'interactive' });
    const url = URL.createObjectURL(new Blob([VOICE_WORKLET], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    voice.src = ctx.createMediaStreamSource(voice.stream);
    voice.node = new AudioWorkletNode(ctx, 'pitch-shifter', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    voice.eq = ctx.createBiquadFilter(); voice.hp = ctx.createBiquadFilter(); voice.lp = ctx.createBiquadFilter();
    voice.hp.type = 'highpass'; voice.lp.type = 'lowpass';
    voice.delay = ctx.createDelay(1); voice.fb = ctx.createGain(); voice.wet = ctx.createGain();
    voice.vol = ctx.createGain(); voice.monitor = ctx.createGain(); voice.dest = ctx.createMediaStreamDestination();
    // mic -> pitch -> tone -> band -> (dry + echo) -> volume -> recordings / cable, and to your headphones if asked
    voice.src.connect(voice.node).connect(voice.eq).connect(voice.hp).connect(voice.lp);
    voice.lp.connect(voice.vol);
    voice.lp.connect(voice.delay); voice.delay.connect(voice.fb).connect(voice.delay); voice.delay.connect(voice.wet).connect(voice.vol);
    voice.vol.connect(voice.dest); voice.vol.connect(voice.monitor).connect(ctx.destination);
    voice.on = true;
    applyVoice(); applyVoiceOut();
    if (ctx.state === 'suspended') await ctx.resume();
    const ms = Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000 + 45);
    voiceStatus(`動作中（声の遅れ 約${ms}ms）。変えた声は録画にも入ります`, 'ok');
    listVoiceOutputs();
    return true;
  } catch (e) {
    console.error(e); stopVoice(); $('#optVoice').checked = false;
    toast('ボイスチェンジャーを使えませんでした', e?.name === 'NotAllowedError' ? 'ブラウザのマイクの許可を確認してください。' : 'このブラウザでは使えない可能性があります（Chrome / Edge を使ってください）。');
    return false;
  }
}
function stopVoice() {
  voice.sendEl?.pause(); voice.sendEl = null;
  if (voice.ownStream) voice.stream?.getTracks().forEach(t => t.stop());
  voice.ctx?.close();
  Object.assign(voice, { on: false, ctx: null, stream: null, node: null, dest: null });
  voiceStatus('');
}
function applyVoice() {
  $('#voicePitchOut').textContent = (+$('#optVoicePitch').value > 0 ? '+' : '') + $('#optVoicePitch').value;
  $('#voiceVolOut').textContent = $('#optVoiceVol').value;
  if (!voice.on) return;
  const p = VOICE_PRESETS[$('#optVoicePreset').value] ?? VOICE_PRESETS.custom, t = voice.ctx.currentTime;
  voice.node.parameters.get('ratio').setValueAtTime(Math.pow(2, +$('#optVoicePitch').value / 12), t);
  voice.node.parameters.get('ring').setValueAtTime(p.ring ?? 0, t);
  const [type, f, gain] = p.eq ?? ['peaking', 1000, 0];
  voice.eq.type = type; voice.eq.frequency.value = f; voice.eq.gain.value = gain;
  voice.hp.frequency.value = p.band ? 400 : 20; voice.lp.frequency.value = p.band ? 3000 : 20000;
  voice.delay.delayTime.value = p.echo ?? 0.2; voice.fb.gain.value = p.echo ? 0.35 : 0; voice.wet.gain.value = p.echo ? 0.6 : 0;
  voice.vol.gain.value = +$('#optVoiceVol').value / 100;
  voice.monitor.gain.value = $('#optVoiceMonitor').checked ? 1 : 0;
}
// a second output (e.g. a virtual audio cable), so Discord / VRChat can take the changed voice as their microphone
async function listVoiceOutputs() {
  const sel = $('#voiceOut'), keep = sel.value;
  if (!('setSinkId' in HTMLMediaElement.prototype)) { sel.disabled = true; $('#voiceOutNote').textContent = 'このブラウザは送り先を選べません（Chrome / Edge なら選べます）'; return; }
  const outs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default');
  sel.textContent = '';
  sel.append(new Option('送らない', ''));
  for (const d of outs) sel.append(new Option(d.label || 'スピーカー', d.deviceId));
  sel.value = [...sel.options].some(o => o.value === keep) ? keep : '';
}
async function applyVoiceOut() {
  voice.sendEl?.pause(); voice.sendEl = null;
  const id = $('#voiceOut').value;
  if (!voice.on || !id) return;
  try {
    const el = new Audio(); el.srcObject = voice.dest.stream;
    await el.setSinkId(id); await el.play();
    voice.sendEl = el;
  } catch (e) { console.error(e); toast('送り先に出せませんでした', '選んだ機器が使えるか確かめてください。'); }
}
// the voice that goes into recordings: changed when the voice changer is on, the microphone as it is otherwise
function recordingVoiceStream() { return voice.on ? voice.dest.stream : mic.stream; }

$('#optVoice').onchange = async () => { if ($('#optVoice').checked) await startVoice(); else stopVoice(); };
$('#optVoicePreset').onchange = () => {
  const p = VOICE_PRESETS[$('#optVoicePreset').value];
  if (p && p.pitch != null) $('#optVoicePitch').value = p.pitch;
  applyVoice();
};
$('#optVoicePitch').oninput = applyVoice;
$('#optVoiceVol').oninput = applyVoice;
$('#optVoiceMonitor').onchange = applyVoice;
$('#voiceOut').onchange = applyVoiceOut;
$('#voiceOut').onfocus = () => { if (voice.on) listVoiceOutputs(); }; // a cable installed meanwhile shows up
applyVoice();
