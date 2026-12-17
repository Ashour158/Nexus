const config = require('eslint-config-expo/flat');
module.exports = [...config, { ignores: ['dist/**', '.expo/**'] }];
