// The worker: the daemon on the machine that runs the llama.cpp server. It takes `summarization` tasks.
// The group and network settings come from BITBREAK_* environment variables (see README.md).
// The model endpoint comes from OPENAI_BASE_URL, OPENAI_API_KEY and OPENAI_MODEL.
//
// Worker type `summarization` is the OASF skill of that name (10302).
// Payload: { log: string }, the text to summarize. `instructions` says how to summarize it.
import { openaiChat } from '@bitbreak/sdk';
import { defineConfig } from '@bitbreak/daemon';
export default defineConfig({
  node: {},
  workers: [
    {
      types: ['summarization'],
      handler: openaiChat({
        system: 'You summarize server error logs for a homelab admin. Be brief and concrete.',
        prompt: (task) => `${task.instructions}\n\n${task.payload.log}`,
      }),
    },
  ],
});
