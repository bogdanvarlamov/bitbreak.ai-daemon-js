// The worker: the daemon on the machine that runs the llama.cpp server. It takes `translation` tasks.
// The group and network settings come from BITBREAK_* environment variables (see README.md).
// The model endpoint comes from OPENAI_BASE_URL, OPENAI_API_KEY and OPENAI_MODEL.
//
// Worker type `translation` is the OASF skill of that name (10401). subtitles.mjs describes the
// payload and the result. If the model's reply is missing a line, the task fails and is retried.
import { openaiChat } from '@bitbreak/sdk';
import { defineConfig } from '@bitbreak/daemon';
import { TRANSLATION_SYSTEM, parseTranslation, translationPrompt } from './subtitles.mjs';

const chat = openaiChat({ system: TRANSLATION_SYSTEM, prompt: (task) => translationPrompt(task.payload) });

export default defineConfig({
  node: {},
  workers: [
    {
      types: ['translation'],
      handler: async (task, ctx) => {
        const reply = await chat(task, ctx);
        const texts = parseTranslation(reply.output, task.payload.lines.length);
        return {
          output: JSON.stringify(texts),
          contentType: 'application/json',
          model: reply.model,
          finishReason: reply.finishReason,
        };
      },
    },
  ],
});
