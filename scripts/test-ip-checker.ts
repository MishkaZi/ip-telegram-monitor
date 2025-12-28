/**
 * Test IP Checker
 *
 * This script tests the IP fetching functionality standalone
 * without running the full application.
 */

import { testIPFetching } from '../src/services/ip-checker';

console.log('IP Checker Test\n');
console.log('This will test fetching your external IP from multiple services.\n');

testIPFetching()
  .then(() => {
    console.log('Test completed!');
    process.exit(0);
  })
  .catch((error) => {
    console.error('Test failed:', error);
    process.exit(1);
  });
