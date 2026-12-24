import "./set-app-domain.ts";
import "./configure-ntfy.ts";
// Registration point for all engine op kinds.
// Each op kind imports this file and self-registers via registerOp.
import "./deploy.ts";
import "./redeploy.ts";
import "./destroy-app.ts";
import "./move.ts";
import "./provision-server.ts";
import "./add-server.ts";
import "./destroy-server.ts";
import "./cascade-redeploy.ts";
import "./deploy-stack.ts";
import "./destroy-stack.ts";
import "./restart-app.ts";
import "./reload-app.ts";
import "./pause-app.ts";
import "./unpause-app.ts";
import "./attach-volume.ts";
import "./attach-existing-volume.ts";
import "./detach-volume.ts";
import "./resize-volume.ts";
import "./remount-volume.ts";
import "./apply-manifest.ts";
import "./apply-app-config.ts";
import "./install-build-worker.ts";
import "./remove-build-worker.ts";
import "./build-delivery.ts";
import "./webhook-build-source.ts";

import "./ci-runner.ts";
