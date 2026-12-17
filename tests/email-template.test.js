const test = require('node:test');
const assert = require('node:assert/strict');

let renderEmailContent;
test.before(async () => {
  ({ renderEmailContent } = await import('../lib/email-template.mjs'));
});

test('renders subject, HTML and text variables', () => {
  const result = renderEmailContent({
    subject: 'Welcome {{name}}',
    html: '<p>Hello {{name}}</p><a href="{{verify_url}}">Verify</a>',
    text: 'Hello {{name}}: {{verify_url}}',
    variables: { name: 'Sandeep', verify_url: 'https://example.com/verify?token=123' }
  });
  assert.equal(result.subject, 'Welcome Sandeep');
  assert.equal(result.html, '<p>Hello Sandeep</p><a href="https://example.com/verify?token=123">Verify</a>');
  assert.match(result.text, /https:\/\/example.com/);
});

test('HTML-escapes untrusted variable values', () => {
  const result = renderEmailContent({subject:'Hi {{name}}',html:'<p>{{name}}</p>',variables:{name:'<script>alert(1)</script>'}});
  assert.equal(result.html, '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
});

test('rejects missing variables and unsafe values', () => {
  assert.throws(() => renderEmailContent({subject:'Hi {{name}}',variables:{}}), /Missing template variable/);
  assert.throws(() => renderEmailContent({subject:'Hi',variables:{name:{bad:true}}}), /strings, numbers, or booleans/);
});

test('rejects subject line injection', () => {
  assert.throws(() => renderEmailContent({subject:'Hi {{name}}',variables:{name:'ok\r\nBcc:evil@example.com'}}), /line breaks/);
});
