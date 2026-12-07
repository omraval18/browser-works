// Run the mock CRM: pnpm mock-crm [--port 4010] [--captcha] [--otp] [--rate-limit 5]
import { parseArgs } from 'node:util';
import { startMockCrm } from './index.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4010' },
    captcha: { type: 'boolean', default: false },
    otp: { type: 'boolean', default: false },
    'rate-limit': { type: 'string', default: '0' },
  },
});
const crm = await startMockCrm(
  { captcha: values.captcha, otp: values.otp, rateLimitMax: Number(values['rate-limit']) },
  Number(values.port),
);
console.log(`mock-crm listening on ${crm.url} (user demo / demo-pass)`);
