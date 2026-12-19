// Check whether the X API account can still spend credits.
//
// A GET on a known tweet is used on purpose: it is billable (like the real
// work this bot does) but it never publishes anything, so it is a safe
// probe. A 402 means the balance is empty; a 200 means posting can resume.
//
//   node scripts/credit-status.mjs
//
// Exit code: 0 = credits available, 2 = credits depleted, 1 = other problem.
import { getAccessToken } from '../src/xToken.mjs';

const probeId = process.env.CREDIT_PROBE_TWEET_ID || '2131880659480150388';

try {
  const token = await getAccessToken();
  const response = await fetch(`https://api.x.com/2/tweets/${probeId}?fields=id`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (response.status === 402) {
    console.log('CREDITS DEPLETED - the bot cannot post right now.');
    console.log('Add credits: https://console.x.com -> your app -> Billing');
    console.log('The publisher will pick the queue up again automatically once credits are available.');
    process.exit(2);
  }
  if (response.ok) {
    console.log('CREDITS AVAILABLE - the bot can post.');
    process.exit(0);
  }
  const body = await response.text();
  console.log(`Could not determine the credit balance (HTTP ${response.status}).`);
  console.log(body.slice(0, 300));
  process.exit(1);
} catch (error) {
  console.log(`Could not reach the X API: ${error.message}`);
  process.exit(1);
}
