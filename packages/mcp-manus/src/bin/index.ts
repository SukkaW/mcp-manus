#!/usr/bin/env node
/* eslint-disable no-console -- CLI output */
import process from 'node:process';
import { extractErrorMessage } from 'foxts/extract-error-message';
import { runCli } from '../cli';

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(extractErrorMessage(error, true, true) ?? 'Unknown error');
    process.exitCode = 1;
  });
