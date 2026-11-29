import { jsonRouter } from '../http/security';

export const healthRouter = jsonRouter();

healthRouter.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});
