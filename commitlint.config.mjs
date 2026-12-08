export default {
  extends: ['@commitlint/config-conventional'],

  // Keep project automation's "[virtualagent] " prefix while validating the
  // conventional commit after it. Human commits may omit the prefix.
  parserPreset: {
    parserOpts: {
      headerPattern: /^(?:\[virtualagent\]\s+)?(\w*)(?:\((.*)\))?!?: (.*)$/,
      breakingHeaderPattern: /^(?:\[virtualagent\]\s+)?(\w*)(?:\((.*)\))?!: (.*)$/,
      headerCorrespondence: ['type', 'scope', 'subject'],
    },
  },
};
