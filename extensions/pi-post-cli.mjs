#!/usr/bin/env node
import { brokerConfigured } from '../rpc-runtime/post-client.mjs';

if (brokerConfigured()) {
  try {
    const { main } = await import('../rpc-runtime/post-cli.mjs');
    console.log(await main());
  } catch {
    console.error('pi-post: broker request failed');
    process.exitCode = 1;
  }
} else {
  await import('./pi-post-legacy.mjs');
}
