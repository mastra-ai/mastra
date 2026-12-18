// A stand-in for Mastra Code under the Workstation's PTY: a pi-tui editor, as Mastra Code's prompt is,
// that shows what the Workstation handed it and logs what it's sent to the file named by its first
// argument. `/exit` and `/crash` end it.
import { appendFileSync } from 'node:fs';
import { Editor, ProcessTerminal, Text, TUI } from '@earendil-works/pi-tui';

const env = name => process.env[name] ?? '-';
const plain = text => text;
const tui = new TUI(new ProcessTerminal());
tui.addChild(
  new Text(
    [
      'Fixture Mastra Code',
      `project ${env('MASTRA_WORKSTATION_PROJECT_ID')} org ${env('MASTRA_WORKSTATION_ORGANIZATION_ID')} resource ${env('MASTRA_WORKSTATION_RESOURCE_ID')}`,
      `gateway ${env('MASTRA_GATEWAY_URL')} key ${env('MASTRA_GATEWAY_API_KEY')}`,
      `model ${env('MASTRACODE_MODEL_ID')}`,
    ].join('\n'),
  ),
);
const sent = new Text('');
tui.addChild(sent);
const editor = new Editor(tui, {
  borderColor: plain,
  selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
});
editor.onSubmit = text => {
  if (process.argv[2]) appendFileSync(process.argv[2], `${JSON.stringify(text)}\n`);
  if (text === '/exit' || text === '/crash') {
    tui.stop();
    process.exit(text === '/exit' ? 0 : 3);
  }
  sent.setText(`sent ${JSON.stringify(text)}`);
  editor.setText('');
  tui.requestRender();
};
tui.addChild(editor);
tui.setFocus(editor);
tui.start();
