// The worker: a daemon on a machine that can reach a model server. It takes `summarize` tasks.
// The group and network settings come from BITBREAK_* environment variables (see README.md).
// The model endpoint comes from OPENAI_BASE_URL, OPENAI_API_KEY and OPENAI_MODEL.
import { openaiChat } from '@bitbreak/sdk';
import { defineConfig } from '@bitbreak/daemon';

export default defineConfig({
  node: {},
  workers: [
    {
      types: ['summarize'],
      handler: openaiChat({
        system: 'You summarize server error logs for the on-call engineer. Be brief and concrete.',
        prompt: (task) => `${task.instructions}\n\n${task.payload.log}`,
      }),
    },
  ],
});
