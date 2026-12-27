const fs = require('fs');
const path = require('path');

const directory = path.resolve(__dirname, '..', 'skills');

function description(markdown) {
  // Bundled playbooks use either an inline description or an indented YAML block.
  const header = markdown.split(/^---\s*$/m)[1] || '';
  const match = header.match(/^description:[ \t]*(.*)$/m);
  if (!match) return '';
  const value = /^[|>][-+]?$/.test(match[1].trim())
    ? header.slice(match.index + match[0].length).match(/^(?:\r?\n[ \t]+[^\r\n]*)+/)?.[0] || ''
    : match[1];
  return value.trim().replace(/\s+/g, ' ').split(/(?<=\.)\s/)[0];
}

function printSkills(positional, json) {
  if (positional.length > 1 || (json && positional.length)) {
    throw new Error('Usage: videogen skills [--json] or videogen skills <name>');
  }
  const names = fs.readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => entry.name.slice(0, -3)).sort();
  if (positional.length) {
    const [name] = positional;
    if (!names.includes(name)) throw new Error('Unknown skill. Run "videogen skills" to list playbooks.');
    process.stdout.write(fs.readFileSync(path.join(directory, name + '.md')));
    return;
  }
  const skills = names.map(name => {
    const file = path.join(directory, name + '.md');
    return { name, description: description(fs.readFileSync(file, 'utf8')), path: file };
  });
  if (json) process.stdout.write(JSON.stringify(skills) + '\n');
  else for (const skill of skills) console.log('%s — %s\n  %s', skill.name, skill.description, skill.path);
}

module.exports = { printSkills };
