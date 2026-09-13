/**
 * TorAPI Test Script
 *
 * Tests the TorAPI search functionality by searching for a test query
 * and displaying the results.
 *
 * Usage: npm run test:torapi
 */

import { searchTorrents } from '../src/services/torapi';
import { initLogger } from '../src/utils/logger';

async function testTorAPI() {
  // Initialize logger for test output
  initLogger({
    logLevel: 'info',
    logFile: '',
  });

  console.log('='.repeat(60));
  console.log('TorAPI Test Script');
  console.log('='.repeat(60));
  console.log('');

  const testQuery = 'test';
  console.log(`Searching for: "${testQuery}"`);
  console.log('');

  try {
    const results = await searchTorrents(testQuery);

    console.log(`Found ${results.length} results`);
    console.log('');

    if (results.length > 0) {
      console.log('Top 3 Results (sorted by seeds):');
      console.log('-'.repeat(60));

      results.slice(0, 3).forEach((result, index) => {
        console.log(`\n${index + 1}. ${result.name}`);
        console.log(`   Provider: ${result.provider}`);
        console.log(`   Size: ${result.size}`);
        console.log(`   Seeds: ${result.seeds} | Peers: ${result.peers}`);
        console.log(`   Date: ${result.date}`);
        console.log(`   URL: ${result.url}`);
      });

      console.log('');
      console.log('-'.repeat(60));
      console.log('✅ TorAPI is working correctly!');
    } else {
      console.log('⚠️  No results found - this might be normal for the test query');
      console.log('   Try searching for a popular movie/series title');
    }

  } catch (error) {
    console.error('');
    console.error('❌ TorAPI Test Failed:');
    console.error(error);
    console.error('');
    console.error('Troubleshooting:');
    console.error('1. Check if TorAPI Docker is running: docker ps | grep torapi');
    console.error('2. Verify TORAPI_BASE_URL in .env file');
    console.error('3. Test TorAPI manually: curl http://localhost:8443/api/search/title/all?query=test&page=0');
    process.exit(1);
  }

  console.log('');
  console.log('='.repeat(60));
}

// Run the test
testTorAPI();
