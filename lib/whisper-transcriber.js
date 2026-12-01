'use strict';

const fs = require('fs');
const path = require('path');

class WhisperTranscriber {
  constructor({ modelPath, idleMs = 5 * 60 * 1000, maxThreads = 4 } = {}) {
    this.modelPath = modelPath;
    this.available = typeof modelPath === 'string' && fs.existsSync(modelPath);
    this.idleMs = idleMs;
    this.maxThreads = maxThreads;
    this.context = null;
    this.contextPromise = null;
    this.idleTimer = null;
    this.queue = Promise.resolve();
  }

  transcribe(audioPath) {
    if (!this.available) return Promise.reject(new Error('The local Whisper model is not installed.'));
    const job = this.queue.then(() => this.run(audioPath));
    this.queue = job.catch(() => {});
    return job;
  }

  async run(audioPath) {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const context = await this.getContext();
    try {
      const { promise } = context.transcribeFile(audioPath, {
        language: 'en',
        maxThreads: this.maxThreads,
        audioCtx: 'auto',
        temperature: 0
      });
      const result = await promise;
      if (result.isAborted) throw new Error('Whisper transcription was interrupted.');
      return result.segments.map(segment => segment.text).join(' ').trim();
    } finally {
      this.scheduleIdle(context);
    }
  }

  async getContext() {
    if (!this.contextPromise) {
      this.contextPromise = import('@fugood/whisper.node')
        .then(({ initWhisper }) => initWhisper({
          filePath: this.modelPath,
          useGpu: false
        }))
        .then(context => {
          this.context = context;
          return context;
        })
        .catch(error => {
          this.contextPromise = null;
          throw error;
        });
    }
    return this.contextPromise;
  }

  scheduleIdle(context) {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.context !== context) return;
      this.context = null;
      this.contextPromise = null;
      context.release().catch(error => console.error('WHISPER CLEANUP ERROR:', error.message));
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  async close() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const context = this.context;
    this.context = null;
    this.contextPromise = null;
    if (context) await context.release();
  }
}

module.exports = { WhisperTranscriber };
