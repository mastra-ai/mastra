import { Octokit } from 'octokit';
import { MastraClient } from '@mastra/client-js';

const GITHUB_PERSONAL_ACCESS_TOKEN = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
const OWNER = process.env.OWNER;
const REPO = process.env.REPO;
const ISSUE_NUMBER = process.env.ISSUE_NUMBER;
const MASTRA_BASE_URL = process.env.MASTRA_BASE_URL;
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;
const MASTRA_TRIAGE_JWT_KEY = process.env.MASTRA_TRIAGE_JWT_KEY;

const mappings = {
  abhiaiyer91: 'U06CK1L4Y94',
  mfrachet: 'U08HBDP3U1J',
  NikAiyer: 'U085YNHJM7Y',
  TheIsrael1: 'U06KH67LQC8',
  YujohnNattrass: 'U08C10D1ETH',
  wardpeet: 'U086EV0DN8H',
  'rase-': 'U088098FP88',
  DanielSLew: 'U08N8GGQKA6',
  PaulieScanlon: 'U08SDV7MY05',
  adeniyii: 'U06EFPQUZ1B',
  rphansen91: 'U071Q1HAHEW',
  adeleke5140: 'U06D49JDUL9',
  TylerBarnes: 'U085QSC8S2K',
  LekoArts: 'U09921EMPJ9',
  roaminro: 'U09BFPD7NKF',
};

// Anyone can open an issue, so its title must not be able to add mentions
// like <!channel> or disguised links like <https://x|text> to the message.
function escapeSlackText(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function main() {
  if (!GITHUB_PERSONAL_ACCESS_TOKEN || !OWNER || !REPO || !ISSUE_NUMBER) {
    console.error('Missing environment variables');
    process.exit(1);
  }

  if (!SLACK_BOT_TOKEN || !CHANNEL_ID) {
    console.error('Missing slack environment variables');
    process.exit(1);
  }

  const octokit = new Octokit({
    auth: GITHUB_PERSONAL_ACCESS_TOKEN,
  });

  const mastraClient = new MastraClient({
    baseUrl: MASTRA_BASE_URL || 'http://localhost:4111',
    headers: {
      Authorization: `Bearer ${MASTRA_TRIAGE_JWT_KEY}`,
    },
  });

  const issue = await octokit.rest.issues.get({
    owner: OWNER,
    repo: REPO,
    issue_number: Number(ISSUE_NUMBER),
  });

  const workflow = await mastraClient.getWorkflow('triageWorkflow');

  const run = await workflow.createRun();

  const result = await run.startAsync({
    inputData: {
      owner: OWNER,
      repo: REPO,
      issueNumber: Number(ISSUE_NUMBER),
    },
  });

  if (result.status === 'success') {
    const workflowOutput = result.result;
    const assignees = workflowOutput.result.assignees
      .map((assignee: string) => mappings[assignee])
      .filter(Boolean)
      .map(assignee => `<@${assignee}>`);

    const response = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SLACK_BOT_TOKEN}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        channel: CHANNEL_ID,
        text: [
          `New issue assigned to ${assignees.join(', ')}`,
          `* Title: ${escapeSlackText(issue.data.title)}`,
          `* Link: https://github.com/${OWNER}/${REPO}/issues/${ISSUE_NUMBER}`,
        ].join('\n'),
      }),
    });
    const body = await response.json();
    if (!body.ok) {
      throw new Error(`Slack chat.postMessage failed: ${body.error}`);
    }
  }
}

main()
  .then(() => {
    console.log('Issue triaged successfully');
    process.exit(0);
  })
  .catch(e => {
    console.error(e);
    process.exit(1);
  });
