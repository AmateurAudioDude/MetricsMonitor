/*
    MPX samples of the tuner for Metrics Monitor v0.1.0 by AAD
    ----------------------------------------------------------
    Replaces the soundcard with a TEF668X V205 module that runs AAD3 firmware.
    MPX patch, scale and measurement by PE5PVB (TEF6686_ESP32 v3.0.0), GPL-3.0.
*/

'use strict';

const { logInfo, logWarn } = require('../../server/console');
const dataHandler = require('../../server/datahandler');
const pluginsApi = require('../../server/plugins_api');

const REQUEST_INTERVAL = 80;
const ANSWER_TIMEOUT = 1000;
const TUNER_ALIVE_TIMEOUT = 1500;   // Signal lines stop during a spectrum scan
const IDLE_TIMEOUT = 5000;
const DATA_TIMEOUT = 2000;
const SETTLE_TIME = 150;            // After tuning
const MAX_REQUESTS = 5;
const RETRY_LATER = 60000;
const LOWEST_FM_FREQUENCY = 64000;
const HIGHEST_FM_FREQUENCY = 108000;

const SAMPLES = 512;
const FFT_LENGTH = 2048;
const PAD = FFT_LENGTH / SAMPLES;
const HIGH_SPEED = 0x4B00;          // 168750 samples per second
const HIGH_SPEED_RATE = 168750;
const FULL_SCALE = 14540;           // 75 kHz at the high speed, 16 bits
const FULL_SCALE_8 = FULL_SCALE / 256;
const HANN_NOISE_WIDTH = 1.5;
const ROUNDING_POWER = SAMPLES * 3 / 8 / 12;
const AVERAGE_TIME = 340;
const PEAK_HOLD = 200;
const PEAK_RELEASE = 1500;
const CENTER_AVERAGE = 16;          // Snapshots, about 2 seconds
const MEAN_AVERAGE = 150;
const TIMING_SPREAD = 20;           // Keeps the snapshots out of step with a 50 Hz tone
const RDS_SCALE = 1.48;             // From effective to peak level, matched to a calibrated soundcard

const SPECTRUM_ORDER = 300;         // Higher shows finer points, but also more chance
const SCOPE_ORDER = 160;
const ROUNDING_SHARE = 0.85;        // Of the noise of the 8 bit samples that is taken off the spectrum
const FLOOR_WIDTH = 50;             // Lines on both sides, 1 kHz
const MODEL_SNAPSHOTS = 4;
const MODEL_FFT_LENGTH = 8192;

// For the oscilloscope the tuner spreads its samples over 49 ms, in pieces of 4 with these pauses in between. That
// is a picture of 28 ms plus one cycle of 50 Hz, so that there is always a place to start the wave
const PIECES = SAMPLES / 4;
const SLOW_STEP = 4;
const PAUSES = Array.from({ length: PIECES }, (_, i) => (i * 29 & 63) * SLOW_STEP);
const SCOPE_EXTRA = 1024;
const SCOPE_VALUES = 1024;          // The next four are the same as MPXCapture
const SCOPE_BEFORE = 128;
const SCOPE_INTERVAL = 5.19 / 192000;
const SCOPE_ARM_KHZ = 0.75;
const SCOPE_PATIENCE = 400;         // Without a place to start the wave
const SCOPE_PACE = 180;
const SCOPE_SLOW_PACE = 240;        // When the stock of pictures runs low
const SCOPE_STOCK = 2;
const METER_INTERVAL = 600;         // The longest time without a normal snapshot
const KERNEL_LENGTH = 10240;        // Samples, 60 ms. A snapshot has to fit in it
const KERNEL_BLUR = 5;              // A piece can be one frame of 4 samples late
const PILOT_COS = Math.cos(2 * Math.PI * 19000 / HIGH_SPEED_RATE);
const NO_PILOT = [2 + 4 * PILOT_COS ** 2, -4 * PILOT_COS, 1].map((weight) => weight / (2 - 2 * PILOT_COS) ** 2);
const BASS_SHARE = 0.05;
const BASS_TIME = 170;              // Samples, 1 ms

const RESPONSE = [
    [1, 1.0034], [2, 1.0043], [5, 1.0045], [8, 1.0030], [12, 1.0012], [15, 0.9986], [19, 0.9955], [25, 0.9955],
    [30, 0.9949], [38, 0.9684], [45, 0.9602], [50, 0.9650], [57, 0.9646], [62, 0.9386], [68, 0.9279], [73, 0.9268]
];

const hann = Float64Array.from({ length: SAMPLES }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SAMPLES));
const cosTable = Float64Array.from({ length: MODEL_FFT_LENGTH / 2 }, (_, i) => Math.cos(2 * Math.PI * i / MODEL_FFT_LENGTH));
const sinTable = Float64Array.from({ length: MODEL_FFT_LENGTH / 2 }, (_, i) => Math.sin(2 * Math.PI * i / MODEL_FFT_LENGTH));
const re = new Float64Array(FFT_LENGTH);
const im = new Float64Array(FFT_LENGTH);
const modelRe = new Float64Array(MODEL_FFT_LENGTH);
const modelIm = new Float64Array(MODEL_FFT_LENGTH);

let lastSignal = 0;
let lastRequest = 0;
let lastWanted = 0;
let lastHeader = 0;
let lastData = 0;
let lastRead = 0;
let settledAt = 0;
let waiting = false;
let running = false;
let working = false;
let requests = 0;
let frequency = null;
let frame = null;

let power = null;
let powerRate = 0;
let pilot = 0;
let rds = 0;
let peak = 0;
let peakHeldUntil = 0;
let center = 0;
let centerCount = 0;
let longMean = 0;
let longVariance = 0;
let meanCount = 0;
let pictures = [];
let lastShown = 0;
let spectrum = new Float64Array(0);
let spectrumOptions = null;
let scopeWanted = false;
let snapshots = [];
let model = null;
let kernel = null;
let lastMeasure = 0;
let lastTrigger = 0;
let slowAsked = false;
let noSlowUntil = 0;
let slowProblem = '';

function fft(re, im) {
    const size = re.length;
    for (let i = 1, j = 0; i < size; i++) {
        let bit = size >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            [re[i], re[j]] = [re[j], re[i]];
            [im[i], im[j]] = [im[j], im[i]];
        }
    }
    for (let length = 2; length <= size; length <<= 1) {
        const half = length >> 1;
        const step = MODEL_FFT_LENGTH / length;
        for (let start = 0; start < size; start += length) {
            for (let k = 0; k < half; k++) {
                const a = start + k, b = a + half;
                const wr = cosTable[k * step], wi = -sinTable[k * step];
                const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
            }
        }
    }
}

function response(khz) {
    const next = RESPONSE.findIndex(([f]) => f >= khz);
    if (next === 0) return RESPONSE[0][1];
    if (next < 0) return RESPONSE[RESPONSE.length - 1][1];
    const [f0, r0] = RESPONSE[next - 1], [f1, r1] = RESPONSE[next];
    return r0 + (r1 - r0) * (khz - f0) / (f1 - f0);
}

const corrections = new Map();

// From the amplitude of a tone in the samples to kHz deviation, with the loss of the averaging and the filters of the tuner undone
function getCorrection(rate, fftLength) {
    const key = `${rate},${fftLength}`;
    if (!corrections.has(key)) {
        const full = FULL_SCALE_8 * HIGH_SPEED_RATE / rate;
        corrections.set(key, Float64Array.from({ length: fftLength / 2 }, (_, k) => {
            const f = k * rate / fftLength;
            return 75 / (full * Math.cos(Math.PI / 2 * f / rate) * response(f / 1000));
        }));
    }
    return corrections.get(key);
}

function bandKhz(from, to) {
    const correction = getCorrection(powerRate, FFT_LENGTH);
    const first = Math.ceil(from * FFT_LENGTH / powerRate), last = Math.floor(to * FFT_LENGTH / powerRate);
    let sum = 0;
    for (let k = first; k <= last; k++) sum += (power[k] - ROUNDING_POWER) * correction[k] ** 2;
    return Math.sqrt(Math.max(0, sum) / (HANN_NOISE_WIDTH * PAD)) / (SAMPLES / 4);
}

// Burg's method over several snapshots, with more weight in the middle of each. Returns the correlation of the
// samples for each of the given orders (the lowest first), which the model carries on to the given lengths
function getCorrelations(wanted) {
    const forward = snapshots.map((samples) => Float64Array.from(samples));
    const backward = snapshots.map((samples) => Float64Array.from(samples));
    const highest = wanted[wanted.length - 1].order;
    const correlation = new Float64Array(highest + 1);
    const a = new Float64Array(highest + 1);
    const previous = new Float64Array(highest + 1);
    const results = [];
    let error = forward.reduce((sum, samples) => samples.reduce((s, v) => s + v * v, sum), 0) / (forward.length * SAMPLES);
    if (!(error > 0)) return results;
    correlation[0] = error;
    a[0] = 1;

    for (let m = 1; m <= highest; m++) {
        let product = 0, energy = 1e-9;
        for (let s = 0; s < forward.length; s++) {
            const f = forward[s], b = backward[s];
            for (let i = m; i < SAMPLES; i++) {
                const weight = (i - m + 1) * (SAMPLES - i), u = f[i], v = b[i - 1];
                product += weight * u * v;
                energy += weight * (u * u + v * v);
            }
        }
        const k = -2 * product / energy * (1 - 1e-9);

        let next = -k * error;
        for (let i = 1; i < m; i++) next -= a[i] * correlation[m - i];
        correlation[m] = next;

        previous.set(a);
        for (let i = 1; i <= m; i++) a[i] = previous[i] + k * previous[m - i];
        error *= 1 - k * k;
        for (let s = 0; s < forward.length; s++) {
            const f = forward[s], b = backward[s];
            for (let i = SAMPLES - 1; i >= m; i--) {
                const u = f[i], v = b[i - 1];
                f[i] = u + k * v;
                b[i] = v + k * u;
            }
        }

        const { order, length } = wanted[results.length];
        if (m === order) results.push(carryOn(correlation, a, order, length));
    }
    return results;
}

function carryOn(correlation, a, order, length) {
    const longer = new Float64Array(length);
    longer.set(correlation.subarray(0, order + 1));
    for (let i = order + 1; i < length; i++) {
        let next = 0;
        for (let j = 1; j <= order; j++) next -= a[j] * longer[i - j];
        longer[i] = next;
    }
    return longer;
}

let modelWindow = new Float64Array(0);

// Correlation of a Hann window, scaled so that a tone gives its amplitude squared
function getModelWindow(length) {
    if (modelWindow.length !== length) {
        modelRe.fill(0);
        modelIm.fill(0);
        for (let i = 0; i < length; i++) modelRe[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / length);
        fft(modelRe, modelIm);
        for (let k = 0; k < MODEL_FFT_LENGTH; k++) {
            modelRe[k] = modelRe[k] ** 2 + modelIm[k] ** 2;
            modelIm[k] = 0;
        }
        fft(modelRe, modelIm);
        modelWindow = modelRe.slice(0, length).map((value) => value / MODEL_FFT_LENGTH / (length / 4) ** 2);
    }
    return modelWindow;
}

// A snapshot is too short for sharp lines. This gives the spectrum that a soundcard with the same fftSize would show
function updateModel(correlation, length, rate) {
    const correction = getCorrection(rate, MODEL_FFT_LENGTH);
    if (!model) model = new Float64Array(MODEL_FFT_LENGTH / 2);
    if (!correlation) {
        model.fill(0);
        return;
    }

    const window = getModelWindow(length);
    modelRe.fill(0);
    modelIm.fill(0);
    modelRe[0] = correlation[0] * window[0];
    for (let i = 1; i < length; i++) modelRe[i] = modelRe[MODEL_FFT_LENGTH - i] = correlation[i] * window[i];
    fft(modelRe, modelIm);

    // The level around each line decides how much of it is rounding noise. That keeps the floor calm, and the
    // harmonic mean hardly notices strong lines nearby
    const lines = model.length, rounding = ROUNDING_SHARE / 12 * window[0];
    const sums = new Float64Array(lines + 1);
    for (let k = 0; k < lines; k++) sums[k + 1] = sums[k] + 1 / Math.max(modelRe[k], 1e-9);
    for (let k = 0; k < lines; k++) {
        const low = Math.max(0, k - FLOOR_WIDTH), high = Math.min(lines, k + FLOOR_WIDTH + 1);
        const around = Math.max((high - low) / (sums[high] - sums[low]), modelRe[k] / 2);
        model[k] = Math.sqrt(Math.max(0, modelRe[k]) * Math.max(0.05, 1 - rounding / around)) * correction[k];
    }
}

// Correlation of the averages of 4 samples. The time of a piece is not exact, so the pilot has to count as noise and
// other high tones for a part
function updateKernel(correlation) {
    const smooth = (values, weights) => values.map((_, i) => {
        let sum = weights[0] * values[i];
        for (let j = 1; j < weights.length; j++) sum += weights[j] * (values[Math.abs(i - j)] + values[Math.min(KERNEL_LENGTH - 1, i + j)]);
        return sum;
    });
    let values = smooth(correlation, [4 / 16, 3 / 16, 2 / 16, 1 / 16]);
    const all = values[0];
    for (let i = 0; i < KERNEL_BLUR; i++) values = smooth(values, [0.5, 0.25]);
    values = smooth(values, NO_PILOT);
    const noise = all - values[0] + 0.002 * correlation[0] + 0.1;

    // The snapshots are too short to show how bass moves, without this it can look like a constant
    values = values.map((value, i) => value + BASS_SHARE * all * Math.exp(-i / BASS_TIME));
    kernel = { values, noise };
}

function getKernel(lag) {
    const position = Math.abs(lag), low = Math.floor(position), { values } = kernel;
    return low < KERNEL_LENGTH - 1 ? values[low] + (values[low + 1] - values[low]) * (position - low) : 0;
}

// Weights of the pieces for the most likely curve through them, with Cholesky's method
function getWeights(times, averages) {
    const rows = times.map((time, i) => Float64Array.from(times.slice(0, i + 1), (other) => getKernel(time - other)));
    const weights = Float64Array.from(averages);
    for (let i = 0; i < PIECES; i++) {
        const row = rows[i];
        row[i] += kernel.noise;
        for (let j = 0; j < i; j++) {
            const other = rows[j];
            let sum = row[j];
            for (let k = 0; k < j; k++) sum -= row[k] * other[k];
            row[j] = sum / other[j];
            row[i] -= row[j] * row[j];
            weights[i] -= row[j] * weights[j];
        }
        row[i] = Math.sqrt(Math.max(row[i], 1e-6));
        weights[i] /= row[i];
    }
    for (let i = PIECES - 1; i >= 0; i--) {
        weights[i] /= rows[i][i];
        for (let j = 0; j < i; j++) weights[j] -= rows[i][j] * weights[i];
    }
    return weights;
}

// Where the wave goes up through zero, or -1. The level before it keeps the pilot from starting it
function getScopeStart(curve, lowestLevel) {
    const last = curve.length - SCOPE_VALUES;
    const armLevel = Math.max(lowestLevel, 0.2 * curve.reduce((max, value) => Math.max(max, Math.abs(value)), 0));
    let armed = false;
    for (let i = 0; i <= last + SCOPE_BEFORE; i++) {
        if (curve[i] < -armLevel) armed = true;
        else if (armed && curve[i] >= 0) {
            if (i >= SCOPE_BEFORE) {
                lastTrigger = Date.now();
                return i - SCOPE_BEFORE;
            }
            armed = false;
        }
    }
    return Date.now() - lastTrigger > SCOPE_PATIENCE ? 0 : -1;
}

function measureSlow({ samples, speed, time }) {
    const zero = getZero(samples);
    if (!kernel) return;

    const pause = (time - PAUSES.reduce((sum, value) => sum + value, 0)) / PIECES;
    const rate = getRate(speed) / 1e6, interval = SCOPE_INTERVAL * 1e6 * rate;
    const times = [];
    for (let i = 0, now = 0; i < PIECES; i++) {
        times.push(now * rate);
        now += pause + PAUSES[i];
    }
    const averages = times.map((_, i) => samples.slice(i * 4, i * 4 + 4).reduce((sum, value) => sum + value, 0) / 4 - zero);
    const weights = getWeights(times, averages);
    const getCurve = (at) => times.reduce((sum, piece, i) => sum + weights[i] * getKernel(at - piece), 0);

    const curve = Float64Array.from({ length: Math.floor(times[PIECES - 1] / interval) + 1 }, (_, i) => getCurve(i * interval));
    const scale = speed / HIGH_SPEED / FULL_SCALE_8;
    const start = getScopeStart(curve, SCOPE_ARM_KHZ / 75 / scale);
    if (start < 0 || curve.length < SCOPE_VALUES) return;

    // The curve has no pilot and no stereo sound, so what is left of the nearest piece goes on top. A lot more than
    // in the other pieces is an edge of the wave inside a piece
    const rest = times.map((piece, i) => {
        const value = getCurve(piece) + zero;
        return samples.slice(i * 4, i * 4 + 4).map((sample) => sample - value);
    });
    const limit = 3 * rest.flat().map(Math.abs).sort((a, b) => a - b)[SAMPLES / 2];
    const lowest = Math.min(...samples) - zero, highest = Math.max(...samples) - zero;
    const scope = [];
    for (let i = start, piece = 0; i < start + SCOPE_VALUES; i++) {
        while (piece < PIECES - 1 && times[piece + 1] - i * interval < i * interval - times[piece]) piece++;
        const value = curve[i] + Math.min(limit, Math.max(-limit, rest[piece][i & 3]));
        scope.push(Math.min(highest, Math.max(lowest, value)) * scale);
    }

    // The viewers calculate the MPX power from all values but draw 1024. The ones after that make up for the high
    // tones that get lost between the pieces
    const power = samples.reduce((sum, value) => sum + (value - zero) ** 2, 0) / SAMPLES * scale ** 2;
    const missing = power * (SCOPE_VALUES + SCOPE_EXTRA) - scope.reduce((sum, value) => sum + value * value, 0);
    scope.push(...Array(SCOPE_EXTRA).fill(Math.min(highest * scale, Math.sqrt(Math.max(0, missing) / SCOPE_EXTRA))));
    pictures.push(scope);
}

// The snapshots don't come at even times, so a few pictures wait here for their turn
function getPicture(sinceLastRead) {
    const now = Date.now();
    if (now >= noSlowUntil) {
        const pace = pictures.length >= SCOPE_STOCK ? SCOPE_PACE : SCOPE_SLOW_PACE;
        if (now - lastShown + sinceLastRead / 2 < pace) return [];
    }
    if (!pictures.length) return [];
    lastShown = now;
    return pictures.shift();
}

// A snapshot is shorter than a cycle of deep bass, so its own average is not the zero line. The middle between the
// highest and lowest values is, unless the sound is lopsided. Then the long average of the snapshots limits it
function getZero(samples) {
    const mean = samples.reduce((sum, value) => sum + value, 0) / SAMPLES;
    meanCount = Math.min(meanCount + 1, MEAN_AVERAGE);
    const difference = mean - longMean;
    longMean += difference / meanCount;
    longVariance += (difference * difference - longVariance) / meanCount;

    if (!centerCount) return mean;
    if (meanCount < 8) return center;
    const limit = 2.5 * Math.sqrt(longVariance / meanCount);
    return Math.min(longMean + limit, Math.max(longMean - limit, center));
}

function getRate(speed) {
    return Math.round(speed * 1125 / 128);
}

function measure({ samples, speed }) {
    const now = Date.now();
    const rate = getRate(speed);
    const zero = getZero(samples);

    re.fill(0);
    im.fill(0);
    for (let i = 0; i < SAMPLES; i++) re[i] = (samples[i] - zero) * hann[i];
    fft(re, im);

    const first = !power || powerRate !== rate;
    if (first) {
        power = new Float64Array(FFT_LENGTH / 2);
        snapshots = [];
    }
    powerRate = rate;
    const weight = first ? 1 : 1 - Math.exp(-(now - lastMeasure) / AVERAGE_TIME);
    lastMeasure = now;
    for (let k = 0; k < FFT_LENGTH / 2; k++) {
        const value = re[k] * re[k] + im[k] * im[k];
        power[k] += (value - power[k]) * weight;
    }

    const pilotWidth = 2.5 * rate / SAMPLES;
    pilot = bandKhz(19000 - pilotWidth, 19000 + pilotWidth);
    rds = bandKhz(54600, 59400) * RDS_SCALE;

    snapshots.push(samples.map((value) => value - zero));
    if (snapshots.length > MODEL_SNAPSHOTS) snapshots.shift();

    if (spectrumOptions || scopeWanted) {
        const { sampleRate, fftSize } = spectrumOptions || {};
        const length = spectrumOptions ? Math.min(MODEL_FFT_LENGTH / 2, Math.max(SAMPLES, Math.round(fftSize / sampleRate * rate))) : 0;
        const wanted = [];
        if (scopeWanted) wanted.push({ order: SCOPE_ORDER, length: KERNEL_LENGTH });
        if (spectrumOptions) wanted.push({ order: SPECTRUM_ORDER, length });
        const correlations = getCorrelations(wanted);
        if (spectrumOptions) updateModel(correlations[wanted.length - 1], length, rate);
        if (scopeWanted) updateKernel(correlations[0] || new Float64Array(KERNEL_LENGTH));
    }

    if (now < noSlowUntil) {
        const scale = speed / HIGH_SPEED / FULL_SCALE_8;
        pictures = [samples.flatMap((value) => [(value - zero) * scale, (value - zero) * scale])];
    }
}

function clear() {
    power = model = kernel = null;
    pilot = rds = peak = 0;
    pictures = [];
    snapshots = [];
}

function startOver() {
    clear();
    frame = null;
    centerCount = meanCount = 0;
    longMean = longVariance = 0;
    settledAt = Date.now() + SETTLE_TIME;
}

// The oscilloscope then shows the 3 ms of the normal snapshots
function stopSlow(problem) {
    if (problem !== slowProblem) logWarn(`[MPX] ${problem}, the oscilloscope shows only 3 ms`);
    slowProblem = problem;
    noSlowUntil = Date.now() + RETRY_LATER;
}

function handleHeader(data) {
    const now = Date.now();
    const [high, low, speed, time, words] = data.match(/.{4}/g).map((value) => parseInt(value, 16));
    const span = (high << 16 >> 16) - (low << 16 >> 16);

    // The highest and lowest values are from the whole time since the last header
    if (span > 0 && lastHeader >= settledAt && now - lastHeader < ANSWER_TIMEOUT) {
        const middle = ((high << 16 >> 16) + (low << 16 >> 16)) / 2 / 256 - 0.5;
        centerCount = Math.min(centerCount + 1, CENTER_AVERAGE);
        center += (middle - center) / centerCount;

        const khz = span / 2 * 75 / FULL_SCALE * speed / HIGH_SPEED;
        if (khz >= peak) {
            peak = khz;
            peakHeldUntil = now + PEAK_HOLD;
        }
    }
    lastHeader = now;

    const rate = getRate(speed);
    frame = { samples: [], speed, time: time * 4, usable: now >= settledAt && rate > 150000 && rate < 180000 };

    if (time) {
        const stored = words === PIECES * 2, fits = frame.time * rate / 1e6 < KERNEL_LENGTH;
        frame.usable &&= stored && fits;
        if (!stored) stopSlow(`The tuner stored ${words / 2} of ${PIECES} pieces`);
        else if (!fits) stopSlow(`The tuner took ${Math.round(frame.time / 1000)} ms for a snapshot`);
    }
}

function handleSamples(text) {
    if (!frame) return;
    let bits = 0, count = 0;
    for (const char of text) {
        bits = (bits << 6 | char.charCodeAt(0) - 48) & 0xFFFF;
        count += 6;
        if (count >= 8) {
            count -= 8;
            frame.samples.push((bits >> count & 0xFF) << 24 >> 24);
        }
    }

    const last = text.length < 32;
    if (!last && frame.samples.length < SAMPLES) return;

    const complete = last && frame.samples.length === SAMPLES;
    if (complete) {
        requests = 0;
        if (!working) logInfo('[MPX] Receiving the MPX samples of the tuner');
        working = true;
        if (frame.usable) {
            lastData = Date.now();
            if (frame.time) measureSlow(frame);
            else measure(frame);
        }
    }
    frame = null;
    waiting = false;
    request();
}

function handleMpxLine(data) {
    if (/^!([0-9A-F]{12}|[0-9A-F]{20})$/.test(data)) handleHeader(data.slice(1));
    else if (/^([0-o]{32}|[0-o]{11})$/.test(data)) handleSamples(data);
    else if (data === '0' && waiting && slowAsked) {
        waiting = slowAsked = false;
        stopSlow('The firmware of the tuner is older than this plugin');
    }
}

const originalHandleData = dataHandler.handleData;

dataHandler.handleData = function (wss, receivedData, rdsWss) {
    if (typeof receivedData !== 'string') return originalHandleData.call(this, wss, receivedData, rdsWss);

    const otherLines = [];
    for (const line of receivedData.split('\n')) {
        if (line.startsWith('Nm')) {
            handleMpxLine(line.slice(2).trim());
            continue;
        }
        otherLines.push(line);
        if (line.startsWith('S')) {
            lastSignal = Date.now();
        } else if (line.startsWith('T')) {
            const newFrequency = parseInt(line.slice(1), 10);
            if (newFrequency !== frequency) startOver();
            frequency = newFrequency;
        } else if (line.startsWith('Z')) {
            startOver();
        }
    }

    if (otherLines.some((line) => line !== '')) originalHandleData.call(this, wss, otherLines.join('\n'), rdsWss);
};

function send(command) {
    lastRequest = Date.now();
    pluginsApi.sendPrivilegedCommand(command, true);
}

function request(wanted) {
    const now = Date.now();
    if (wanted) lastWanted = now;

    if (now - lastSignal > TUNER_ALIVE_TIMEOUT) return;
    if (now - lastWanted > IDLE_TIMEOUT) {
        if (running) send('Nm0');
        running = waiting = false;
        return;
    }

    const khz = frequency ?? Number(dataHandler.dataToSend.freq) * 1000;
    if (!(khz >= LOWEST_FM_FREQUENCY && khz <= HIGHEST_FM_FREQUENCY)) return;

    const interval = requests >= MAX_REQUESTS ? RETRY_LATER : waiting ? ANSWER_TIMEOUT : REQUEST_INTERVAL;
    if (now - lastRequest < interval) return;

    if (++requests === MAX_REQUESTS) {
        logWarn('[MPX] No MPX samples from the tuner, this needs a TEF668X V205 module with AAD3 firmware');
        working = false;
    }
    running = waiting = true;
    lastRequest = now;
    const enough = spectrumOptions ? slowAsked : pictures.length > SCOPE_STOCK || now - lastMeasure > METER_INTERVAL;
    slowAsked = scopeWanted && kernel !== null && now >= noSlowUntil && !enough;
    const command = slowAsked ? `Nm2${SLOW_STEP}` : 'Nm1';
    setTimeout(() => {
        if (running) pluginsApi.sendPrivilegedCommand(command, true);
    }, Math.random() * TIMING_SPREAD);
}

function updateSpectrum({ sampleRate, fftSize, attack, decay, spectrumGain }) {
    const bins = fftSize / 2;
    if (spectrum.length !== bins) spectrum = new Float64Array(bins);

    for (let i = 0; i < bins; i++) {
        let value = 0;
        const k = i * sampleRate / fftSize * MODEL_FFT_LENGTH / (powerRate || HIGH_SPEED_RATE);
        const low = Math.floor(k);
        if (model && low + 1 < model.length) {
            value = (model[low] + (model[low + 1] - model[low]) * (k - low)) / 75 * 7.5 * spectrumGain;   // MPXCapture sends 7.5 for full scale
        }
        spectrum[i] += (value - spectrum[i]) * (value > spectrum[i] ? attack : decay);
    }
    return Array.from(spectrum);
}

// Called for every message to the viewers, returns the same values as a line of MPXCapture
function read(options) {
    const now = Date.now();
    spectrumOptions = options.spectrum ? options : null;
    scopeWanted = options.scope;
    request(options.spectrum || options.scope || options.meters);

    if (now - lastData > DATA_TIMEOUT) clear();
    if (now > peakHeldUntil) peak *= Math.exp(-(now - Math.max(lastRead, peakHeldUntil)) / PEAK_RELEASE);
    const picture = options.scope ? getPicture(now - lastRead) : [];
    if (!options.scope) pictures = [];
    lastRead = now;

    return {
        p: pilot * options.meterGain,
        r: rds * options.meterGain,
        m: peak * options.meterGain,
        s: options.spectrum ? updateSpectrum(options) : [],
        o: picture.map((value) => value * options.scopeGain)
    };
}

module.exports = { read };
