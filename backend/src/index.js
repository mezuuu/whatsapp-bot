import 'dotenv/config';
import { createBackendServer } from './serverFactory.js';

const PORT = Number(process.env.PORT || 7860);
const { server, tokenStore, sessionManager } = createBackendServer();

server.listen(PORT, '0.0.0.0', async () => {
  console.log(`Backend server listening on http://0.0.0.0:${PORT}`);
  const tokens = await tokenStore.listTokens();
  sessionManager.startSavedSessions(tokens);
});
