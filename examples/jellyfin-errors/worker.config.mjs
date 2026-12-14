// The worker: the daemon on the machine that runs the llama.cpp server. It takes `summarization` tasks.
// The data dir comes from BITBREAK_DATA_DIR (see README.md), and the model endpoint from
// OPENAI_BASE_URL, OPENAI_API_KEY and OPENAI_MODEL.
//
// Worker type `summarization` is the OASF skill of that name (10302).
// Data: { log: string }, the text to summarize. `instructions` says how to summarize it.
import { openaiChat } from '@bitbreak/sdk';
import { defineConfig } from '@bitbreak/daemon';

export default defineConfig({
  workers: [
    {
      types: ['summarization'],
      handler: openaiChat({
        system: 'You summarize server error logs for a homelab admin. Be brief and concrete.',
        // A summary that was sent back, such as one too long for the task's checks, comes back with the reason.
        prompt: (task) =>
          [task.instructions, task.last_reason && `Your last summary was sent back: ${task.last_reason}`, task.data.log]
            .filter(Boolean)
            .join('\n\n'),
      }),
    },
  ],
});
