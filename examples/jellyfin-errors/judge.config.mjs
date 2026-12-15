// The media server's daemon. Its member posts the tasks, and so judges their deliveries. It accepts
// each delivery that passes its task's checks, and sends back the others, with the failed checks as
// the reason for the worker's next attempt. The data dir comes from BITBREAK_DATA_DIR (see README.md).
import { acceptIfChecksPass } from '@bitbreak/sdk';
import { defineConfig } from '@bitbreak/daemon';

export default defineConfig({
  judges: [{ accept: acceptIfChecksPass }],
});
