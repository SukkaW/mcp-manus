import { describe, it } from 'mocha';
import { expect } from 'earl';
import { HELP_TOPICS, helpText, INSTRUCTIONS, packageRoot, parseSkill, PROJECT_INSTRUCTION, PROJECT_SNIPPET, readSkill, sections, SKILL_NAME, TOPIC_SECTIONS } from '.';

describe('guidance', () => {
  const skill = readSkill(packageRoot());

  it('reads the skill frontmatter and keeps within the host limits', () => {
    expect(skill.name).toEqual(SKILL_NAME);
    // Claude Code truncates the listing text at 1,536 characters; Codex shortens long descriptions first.
    expect(skill.description.length).toBeLessThanOrEqual(1536);
    expect(skill.description.startsWith('Run tasks on Manus')).toEqual(true);
    expect(skill.body.split('\n').length).toBeLessThanOrEqual(300);
    expect(skill.body.startsWith('# Working with Manus')).toEqual(true);
  });

  it('keeps the server instructions under the Claude Code cap with a self-contained opening', () => {
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(4096);
    // Codex reads the first 512 characters on their own.
    expect(INSTRUCTIONS.slice(0, 512)).toInclude('manus_* tools');
    expect(PROJECT_INSTRUCTION).not.toInclude('JSON');
    expect(PROJECT_SNIPPET.split('\n').length).toBeLessThanOrEqual(15);
  });

  it('serves every text topic from sections that exist', () => {
    const all = sections(skill.body);
    const topics = Object.keys(TOPIC_SECTIONS) as Array<keyof typeof TOPIC_SECTIONS>;
    for (let i = 0, len = topics.length; i < len; i++) {
      const wanted = TOPIC_SECTIONS[topics[i]];
      for (let j = 0, jlen = wanted.length; j < jlen; j++) expect(all.has(wanted[j])).toEqual(true);
    }
    expect(helpText('overview', skill)).toEqual(skill.body);
    expect(helpText('questions', skill).startsWith('## Questions from Manus')).toEqual(true);
    expect(helpText('delegation', skill)).toInclude('## Choose the target');
    expect(helpText('delegation', skill)).toInclude('## Read the result');
    expect(helpText('delegation', skill)).not.toInclude('## Questions from Manus');
    expect(HELP_TOPICS).toEqual(['overview', 'delegation', 'questions', 'catalog']);
  });

  it('rejects a skill file without the two required fields', () => {
    expect(() => parseSkill('# no frontmatter')).toThrow('SKILL.md has no frontmatter');
    expect(() => parseSkill('---\nname: x\n---\nbody')).toThrow('needs name and description');
    expect(parseSkill('---\nname: x\ndescription: y: z\n---\n\nbody\n')).toEqual({ name: 'x', description: 'y: z', body: 'body' });
  });
});
