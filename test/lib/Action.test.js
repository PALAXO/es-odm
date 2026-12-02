import { Readable } from 'stream';

import bootstrapTest from '../bootstrapTests.js';
import { callEs, createClass, esClient, esErrors, sendBulk, setConfiguration, setLoggerConfig } from '../../index.js';
import Action from '../../lib/Action.js';

describe(`Action class`, function() {
    this.timeout(testTimeout);

    /**
     * Wraps given object into a streamed ES response, as returned by the streamed ES endpoints
     * @param body {Object} Response body
     * @param headers {Object=} Response headers
     * @returns {Object} ES response envelope
     */
    function streamedResponse(body, headers = {}) {
        return {
            body: Readable.from([Buffer.from(JSON.stringify(body))]),
            statusCode: 200,
            headers: headers,
            meta: {}
        };
    }

    /**
     * Creates a bulk response matching given operations
     * @param operations {Array<Object>} Bulk operations
     * @param errors {boolean} True to fail all the items
     * @returns {Object} ES bulk response body
     */
    function bulkResponseBody(operations, errors = false) {
        const items = [];
        for (let i = 0; i < operations.length; i += 2) {
            //The client gets the lines already serialized
            items.push({
                index: {
                    _id: JSON.parse(operations[i]).index._id,
                    status: (errors) ? 400 : 201,
                    result: (errors) ? void 0 : `created`
                }
            });
        }

        return {
            took: 1,
            errors: errors,
            items: items
        };
    }

    /**
     * Creates bulk operations for given number of documents
     * @param count {number} Number of documents
     * @returns {Array<Object>} Bulk operations
     */
    function bulkOperations(count) {
        const operations = [];
        for (let i = 0; i < count; i++) {
            operations.push({ index: { _index: `odmtest_users`, _id: `bulked${i}` } });
            operations.push({ status: `:)`, name: `bulked${i}` });
        }
        return operations;
    }

    describe(`callEs()`, () => {
        it(`repeats the call when ES responds with 429`, async () => {
            const originalClient = esClient.client;
            let callCounter = 0;
            try {
                esClient.client = {
                    tooManyRequests: async () => {
                        callCounter++;
                        if (callCounter <= 2) {
                            const error = Error(`Too Many Requests`);
                            error.statusCode = 429;
                            throw error;
                        }
                        return { body: { finally: `ok` }, statusCode: 200, headers: {}, meta: {} };
                    }
                };

                const result = await callEs(`tooManyRequests`);
                expect(callCounter).to.equal(3);
                expect(result.body.finally).to.equal(`ok`);
            } finally {
                esClient.client = originalClient;
            }
        });

        it(`doesn't repeat the call when ES responds with an unavailable status`, async () => {
            //A 5xx gives no guarantee that the call was not executed, so repeating it could duplicate a write
            for (const statusCode of [500, 502, 503, 504]) {
                const originalClient = esClient.client;
                let callCounter = 0;
                try {
                    esClient.client = {
                        unavailable: async () => {
                            callCounter++;
                            const error = Error(`Service Unavailable`);
                            error.statusCode = statusCode;
                            throw error;
                        }
                    };

                    await expect(callEs(`unavailable`)).to.be.eventually.rejectedWith(`Service Unavailable`);
                    expect(callCounter).to.equal(1);
                } finally {
                    esClient.client = originalClient;
                }
            }
        });

        it(`doesn't repeat the call for a status which is not retriable`, async () => {
            const originalClient = esClient.client;
            let callCounter = 0;
            try {
                esClient.client = {
                    badRequest: async () => {
                        callCounter++;
                        const error = Error(`Bad Request`);
                        error.statusCode = 400;
                        throw error;
                    }
                };

                await expect(callEs(`badRequest`)).to.be.eventually.rejectedWith(`Bad Request`);
                expect(callCounter).to.equal(1);
            } finally {
                esClient.client = originalClient;
            }
        });

        it(`gives up repeating after the configured number of retries`, async () => {
            const originalClient = esClient.client;
            let callCounter = 0;
            try {
                esClient.client = {
                    tooManyRequests: async () => {
                        callCounter++;
                        const error = Error(`Too Many Requests`);
                        error.statusCode = 429;
                        throw error;
                    }
                };

                await expect(callEs(`tooManyRequests`)).to.be.eventually.rejectedWith(`Too Many Requests`);

                //The initial call plus all the retries
                expect(callCounter).to.equal(bootstrapTest.nconf.get(`es:retries:maxRetries`) + 1);
            } finally {
                esClient.client = originalClient;
            }
        });

        describe(`batch writing APIs`, () => {
            //What ES answers when a by-query or reindex call gives up on a rejected batch - the counts report what it wrote
            const rejectedAfter = (counts) => new esErrors.ResponseError({
                body: {
                    took: 10, timed_out: false, total: 10, updated: 0, created: 0, deleted: 0, batches: 2, version_conflicts: 0, noops: 0,
                    failures: [{ status: 429, cause: { type: `es_rejected_execution_exception` } }],
                    ...counts
                },
                statusCode: 429, headers: {}, warnings: null, meta: {}
            });
            //What ES answers when it refuses a request before starting it
            const rejectedBeforeStart = () => new esErrors.ResponseError({
                body: { error: { type: `es_rejected_execution_exception` }, status: 429 },
                statusCode: 429, headers: {}, warnings: null, meta: {}
            });
            const succeeded = { body: { updated: 10, created: 10, deleted: 10, failures: [] }, statusCode: 200, headers: {}, meta: {} };

            let originalClient;
            beforeEach(() => {
                originalClient = esClient.client;
            });
            afterEach(() => {
                esClient.client = originalClient;
            });

            /**
             * Replaces the client by a stub answering the given API with the given answers, one per call
             * @param apiName {string} Name of the client API
             * @param answers {Array<*>} Errors to throw or responses to return, the last one repeats
             * @returns {{calls: number}} Call counter
             */
            const stubApi = (apiName, answers) => {
                const counter = { calls: 0 };
                esClient.client = {
                    [apiName]: async () => {
                        const answer = answers[Math.min(counter.calls, answers.length - 1)];
                        counter.calls++;
                        if (answer instanceof Error) {
                            throw answer;
                        }
                        return answer;
                    }
                };
                return counter;
            };

            it(`doesn't repeat an updateByQuery which ES rejected after writing`, async () => {
                const MyClass = createClass(`users`).in(`odmtest`);
                const counter = stubApi(`updateByQuery`, [rejectedAfter({ updated: 3 })]);

                let thrownError;
                try {
                    await MyClass.updateByQuery({ query: { match_all: {} }, script: { source: `ctx._source.counter += 1` } });
                } catch (e) {
                    thrownError = e;
                }

                //Repeating it would add one more to the three documents ES already wrote
                expect(counter.calls).to.equal(1);
                expect(thrownError).to.be.an.instanceOf(esErrors.ResponseError);
                expect(thrownError.statusCode).to.equal(429);
                expect(thrownError.body.updated).to.equal(3);
            });

            it(`doesn't repeat a deleteByQuery or a reindex which ES rejected after writing`, async () => {
                const MyClass = createClass(`users`).in(`odmtest`);
                const MyDestination = createClass(`documents`).in(`odmtest`);

                const deleteCounter = stubApi(`deleteByQuery`, [rejectedAfter({ deleted: 2 })]);
                await expect(MyClass.deleteByQuery({ query: { match_all: {} } })).to.be.eventually.rejectedWith(esErrors.ResponseError);
                expect(deleteCounter.calls).to.equal(1);

                const reindexCounter = stubApi(`reindex`, [rejectedAfter({ created: 2 })]);
                await expect(MyClass.reindex(MyDestination)).to.be.eventually.rejectedWith(esErrors.ResponseError);
                expect(reindexCounter.calls).to.equal(1);
            });

            it(`doesn't repeat a raw batch writing call which ES rejected after writing`, async () => {
                const counter = stubApi(`updateByQuery`, [rejectedAfter({ updated: 1 })]);

                await expect(callEs(`updateByQuery`, { index: `odmtest_users` })).to.be.eventually.rejectedWith(esErrors.ResponseError);
                expect(counter.calls).to.equal(1);
            });

            it(`repeats a batch writing call which ES rejected before writing anything`, async () => {
                const MyClass = createClass(`users`).in(`odmtest`);

                //Refused before it started
                const refusedCounter = stubApi(`updateByQuery`, [rejectedBeforeStart(), succeeded]);
                const refusedResult = await MyClass.updateByQuery({ query: { match_all: {} }, script: { source: `ctx._source.counter += 1` } });
                expect(refusedCounter.calls).to.equal(2);
                expect(refusedResult.updated).to.equal(10);

                //Started, but gave up already on its first batch - nothing is written, so it is safe to send again
                const emptyCounter = stubApi(`deleteByQuery`, [rejectedAfter({}), succeeded]);
                const emptyResult = await MyClass.deleteByQuery({ query: { match_all: {} } });
                expect(emptyCounter.calls).to.equal(2);
                expect(emptyResult.deleted).to.equal(10);
            });

            it(`keeps repeating a rejected call of any other API`, async () => {
                //The counts of a batch writing answer mean nothing for an API which does not write in batches
                const counter = stubApi(`count`, [rejectedAfter({ updated: 3 }), { body: { count: 7 }, statusCode: 200, headers: {}, meta: {} }]);

                const counted = await createClass(`users`).in(`odmtest`).count({ query: { match_all: {} } });
                expect(counter.calls).to.equal(2);
                expect(counted).to.equal(7);
            });
        });

        it(`follows the retry policy set at runtime`, async () => {
            const originalRetries = { ...bootstrapTest.nconf.get(`es:retries`) };
            const originalClient = esClient.client;
            let callCounter = 0;
            try {
                esClient.client = {
                    tooManyRequests: async () => {
                        callCounter++;
                        const error = Error(`Too Many Requests`);
                        error.statusCode = 429;
                        throw error;
                    }
                };

                //A consumer with an own nconf instance has no other way to reach the policy
                setConfiguration({ retries: { base: 1, maxRetries: 2 } });
                expect(bootstrapTest.nconf.get(`es:retries`)).to.deep.equal({ base: 1, maxRetries: 2 });

                const start = Date.now();
                await expect(callEs(`tooManyRequests`)).to.be.eventually.rejectedWith(`Too Many Requests`);
                expect(callCounter).to.equal(3);
                //A base of one waits about 100 ms before each retry, the default base would wait 200 + 400 ms
                expect(Date.now() - start).to.be.below(500);

                //Nonsense values are ignored, the policy stays as it was
                setConfiguration({ retries: { base: 0, maxRetries: -1 } });
                setConfiguration({ retries: { base: `nonsense`, maxRetries: `nonsense` } });
                expect(bootstrapTest.nconf.get(`es:retries`)).to.deep.equal({ base: 1, maxRetries: 2 });

                //Zero retries is a valid policy - the call is not repeated at all
                setConfiguration({ retries: { maxRetries: `0` } });
                callCounter = 0;
                await expect(callEs(`tooManyRequests`)).to.be.eventually.rejectedWith(`Too Many Requests`);
                expect(callCounter).to.equal(1);
            } finally {
                esClient.client = originalClient;
                bootstrapTest.nconf.set(`es:retries:base`, originalRetries.base);
                bootstrapTest.nconf.set(`es:retries:maxRetries`, originalRetries.maxRetries);
            }
        });
    });

    describe(`sendBulk()`, () => {
        it(`splits the payload when ES responds with 413 and merges the responses`, async () => {
            const originalClient = esClient.client;
            const usedBulkSizes = [];
            try {
                esClient.client = {
                    bulk: async ({ operations }) => {
                        if (operations.length > 2) {
                            const error = Error(`Request Entity Too Large`);
                            error.meta = { statusCode: 413 };
                            throw error;
                        }

                        usedBulkSizes.push(operations.length);
                        //Only the second chunk fails - the merged response must report the errors
                        return streamedResponse(bulkResponseBody(operations, usedBulkSizes.length === 2));
                    }
                };

                const response = await sendBulk(bulkOperations(3));

                //Sizes 6 and 4 were refused, the payload was finally sent by chunks of 2
                expect(usedBulkSizes).to.deep.equal([2, 2, 2]);
                expect(response.took).to.equal(3);
                expect(response.errors).to.be.true;
                expect(response.items.length).to.equal(3);
                expect(response.items.map((item) => item.index.status)).to.deep.equal([201, 400, 201]);
                expect(response.items.map((item) => item.index._id)).to.deep.equal([`bulked0`, `bulked1`, `bulked2`]);
            } finally {
                esClient.client = originalClient;
            }
        });

        it(`splits the payload also on the 'Invalid string length' error`, async () => {
            const originalClient = esClient.client;
            const usedBulkSizes = [];
            try {
                esClient.client = {
                    bulk: async ({ operations }) => {
                        if (operations.length > 4) {
                            throw Error(`Invalid string length`);
                        }

                        usedBulkSizes.push(operations.length);
                        return streamedResponse(bulkResponseBody(operations));
                    }
                };

                const response = await sendBulk(bulkOperations(4));

                expect(usedBulkSizes).to.deep.equal([4, 4]);
                expect(response.errors).to.be.false;
                expect(response.items.length).to.equal(4);
            } finally {
                esClient.client = originalClient;
            }
        });

        it(`can't split the payload below two operations`, async () => {
            const originalClient = esClient.client;
            try {
                esClient.client = {
                    bulk: async () => {
                        const error = Error(`Request Entity Too Large`);
                        error.meta = { statusCode: 413 };
                        throw error;
                    }
                };

                let thrownError;
                try {
                    await sendBulk(bulkOperations(3));
                } catch (e) {
                    thrownError = e;
                }

                expect(thrownError).not.to.be.undefined;
                expect(thrownError.message).to.equal(`Bulk operation failed despite the bulk size is 2.`);

                //The status of the original failure has to survive, consumers map ES errors by it
                expect(thrownError.statusCode).to.equal(413);
                expect(thrownError.meta.statusCode).to.equal(413);
                expect(thrownError.cause.message).to.equal(`Request Entity Too Large`);
            } finally {
                esClient.client = originalClient;
            }
        });

        it(`gives up on a refused tail chunk by its own length`, async () => {
            const originalClient = esClient.client;
            const sentSizes = [];
            try {
                esClient.client = {
                    bulk: async ({ operations }) => {
                        sentSizes.push(operations.length);
                        //More than four lines, or the last delete, are too large
                        if (operations.length > 4 || operations.some((line) => line.includes(`"_id":"refused"`))) {
                            const error = Error(`Request Entity Too Large`);
                            error.meta = { statusCode: 413 };
                            throw error;
                        }
                        return streamedResponse({ took: 1, errors: false, items: operations.map(() => ({ delete: { status: 200 } })) });
                    }
                };

                //Nine single line deletes
                const operations = [];
                for (let i = 0; i < 8; i++) {
                    operations.push({ delete: { _index: `odmtest_users`, _id: `deleted${i}` } });
                }
                operations.push({ delete: { _index: `odmtest_users`, _id: `refused` } });

                let thrownError;
                try {
                    await sendBulk(operations);
                } catch (e) {
                    thrownError = e;
                }

                //The refused single line tail is not sent again with a bulk size it can't be split by
                expect(sentSizes).to.deep.equal([9, 4, 4, 1]);
                expect(thrownError.message).to.equal(`Bulk operation failed despite the bulk size is 1.`);
                expect(thrownError.statusCode).to.equal(413);
            } finally {
                esClient.client = originalClient;
            }
        });

        it(`reports a payload which is too long for a string without a status code`, async () => {
            const originalClient = esClient.client;
            try {
                esClient.client = {
                    bulk: async () => {
                        //The V8 error of the client serializer carries no ES response at all
                        throw new RangeError(`Invalid string length`);
                    }
                };

                let thrownError;
                try {
                    await sendBulk(bulkOperations(3));
                } catch (e) {
                    thrownError = e;
                }

                expect(thrownError).not.to.be.undefined;
                expect(thrownError.message).to.equal(`Bulk operation failed despite the bulk size is 2.`);
                expect(thrownError.statusCode).to.be.undefined;
                expect(thrownError.cause.message).to.equal(`Invalid string length`);
            } finally {
                esClient.client = originalClient;
            }
        });

        it(`rethrows any other bulk error`, async () => {
            const originalClient = esClient.client;
            try {
                esClient.client = {
                    bulk: async () => {
                        throw Error(`Something completely different.`);
                    }
                };

                await expect(sendBulk(bulkOperations(3)))
                    .to.be.eventually.rejectedWith(`Something completely different.`);
            } finally {
                esClient.client = originalClient;
            }
        });

        describe(`maximum bulk size`, () => {
            let originalMaxSize;
            beforeEach(() => {
                originalMaxSize = bootstrapTest.nconf.get(`es:bulk:maxSizeB`);
            });

            afterEach(() => {
                //The maximum is stored in the global configuration
                bootstrapTest.nconf.set(`es:bulk:maxSizeB`, originalMaxSize);
            });

            /**
             * Runs given function while recording the operations of every bulk request sent to ES
             * @param fn {function(): Promise<*>} Function to run
             * @param onRequest {function(): void=} Called before each request is sent
             * @returns {Promise<{result: *, requests: Array<Array<*>>}>} Result of the function and the operations of the requests
             */
            async function recordBulkRequests(fn, onRequest = void 0) {
                const client = esClient.client;
                const originalBulk = client.bulk;
                const requests = [];
                client.bulk = function(params, options) {
                    requests.push(params.operations);
                    onRequest?.();
                    return originalBulk.call(this, params, options);
                };

                try {
                    const result = await fn();
                    return { result, requests };
                } finally {
                    delete client.bulk;
                    if (client.bulk !== originalBulk) {
                        client.bulk = originalBulk;
                    }
                }
            }

            /**
             * Creates bulk operations indexing users of given name
             * @param count {number} Number of users
             * @param name {string} Name of every user
             * @returns {Array<Object>} Bulk operations
             */
            function userOperations(count, name) {
                const operations = [];
                for (let i = 0; i < count; i++) {
                    operations.push({ index: { _index: `odmtest_users`, _id: `capped${i}` } });
                    operations.push({ status: `:)`, name: name });
                }
                return operations;
            }

            /**
             * Returns the size of the request body ES receives for given operations
             * @param operations {Array<Object | string>} Bulk operations
             * @returns {number} Body size in UTF-8 bytes
             */
            function bodyBytes(operations) {
                return operations.reduce((sum, line) => {
                    return sum + Buffer.byteLength((typeof line === `string`) ? line : JSON.stringify(line)) + 1;
                }, 0);
            }

            /**
             * Sets the maximum bulk size in bytes through the public configuration
             * @param bytes {number} Maximum size
             */
            function setMaxBytes(bytes) {
                setConfiguration({ bulk: { maxSizeMiB: bytes / 1048576 } });
                expect(bootstrapTest.nconf.get(`es:bulk:maxSizeB`)).to.equal(bytes);
            }

            it(`splits a bulk larger than the maximum before sending it`, async () => {
                const operations = userOperations(8, `x`.repeat(200));
                const pairBytes = bodyBytes(operations.slice(0, 2));
                //Neither all the eight documents nor four of them fit, two do
                const maxBytes = Math.floor(2.5 * pairBytes);
                setMaxBytes(maxBytes);

                let response;
                const { result: records, requests } = await recordBulkRequests(async () => {
                    return bootstrapTest.captureStdout(async () => {
                        response = await sendBulk(operations);
                    });
                });

                //8 documents (16 lines) were split into 8 lines and then into 4 lines, without sending anything before
                expect(requests.map((request) => request.length)).to.deep.equal([4, 4, 4, 4]);
                for (const request of requests) {
                    expect(bodyBytes(request)).to.be.at.most(maxBytes);
                }

                const warnings = records.filter((record) => record.type === `bulkTooLarge`);
                expect(warnings.length).to.equal(2);
                expect(warnings[0].level).to.equal(40);
                expect(warnings[0].action).to.equal(`sendBulk`);
                expect(warnings[0].msg).to.equal(`The bulk payload exceeds the maximum size of ${maxBytes} bytes, will try again with split payload.`);

                //The merged response lists the items in the order of the operations
                expect(response.errors).to.be.false;
                expect(response.items.map((item) => item.index._id)).to.deep.equal([0, 1, 2, 3, 4, 5, 6, 7].map((i) => `capped${i}`));
                expect(response.items.every((item) => item.index.status === 201)).to.be.true;

                const found = await createClass(`users`).in(`odmtest`).find([0, 1, 2, 3, 4, 5, 6, 7].map((i) => `capped${i}`));
                expect(found.length).to.equal(8);
            });

            it(`sends a bulk within the maximum in a single request of the already serialized lines`, async () => {
                const operations = userOperations(8, `x`.repeat(200));
                setMaxBytes(bodyBytes(operations));

                const myAction = new Action(`sendBulk`);
                const { result: response, requests } = await recordBulkRequests(async () => {
                    return myAction.sendBulk(operations);
                });
                myAction.finish();

                //Every line was serialized once by the library, the client passes strings through unchanged
                expect(requests.length).to.equal(1);
                expect(requests[0]).to.deep.equal(operations.map((line) => JSON.stringify(line)));

                //The raw client response, not a merged one
                expect(response.statusCode).to.equal(200);
                expect(response.body.errors).to.be.false;
                expect(response.body.items.length).to.equal(8);
            });

            it(`splits a short tail chunk by its own length`, async () => {
                //Three small documents followed by two large ones - all five don't fit, the small ones do, the large ones don't
                const small = userOperations(3, `s`.repeat(50));
                const large = userOperations(2, `l`.repeat(400)).map((line) => {
                    return (line.index) ? { index: { ...line.index, _id: line.index._id.replace(`capped`, `cappedLarge`) } } : line;
                });
                const operations = [...small, ...large];
                setMaxBytes(Math.floor(1.5 * bodyBytes(large.slice(0, 2))));
                expect(bodyBytes(small)).to.be.at.most(bootstrapTest.nconf.get(`es:bulk:maxSizeB`));

                let response;
                const { result: records, requests } = await recordBulkRequests(async () => {
                    return bootstrapTest.captureStdout(async () => {
                        response = await sendBulk(operations);
                    });
                });

                //10 lines were split into 6, the 4 lines left were split into 2 at once, without another pass over the same lines
                expect(requests.map((request) => request.length)).to.deep.equal([6, 2, 2]);
                expect(records.filter((record) => record.type === `bulkTooLarge`).length).to.equal(2);
                expect(response.items.map((item) => item.index._id)).to.deep.equal([`capped0`, `capped1`, `capped2`, `cappedLarge0`, `cappedLarge1`]);
                expect(response.errors).to.be.false;
            });

            it(`sends one or two lines exceeding the maximum anyway`, async () => {
                const operations = userOperations(2, `x`.repeat(200));
                //Smaller than a single line
                setMaxBytes(50);

                const { result: response, requests } = await recordBulkRequests(async () => {
                    return sendBulk(operations);
                });

                //Split down to the operation line with its payload, which is sent although it exceeds the maximum
                expect(requests.map((request) => request.length)).to.deep.equal([2, 2]);
                expect(response.errors).to.be.false;
                expect(response.items.map((item) => item.index._id)).to.deep.equal([`capped0`, `capped1`]);

                //A single delete operation is a single line
                const { result: deleteResponse, requests: deleteRequests } = await recordBulkRequests(async () => {
                    return sendBulk([{ delete: { _index: `odmtest_users`, _id: `capped0` } }]);
                });
                expect(deleteRequests.length).to.equal(1);
                expect(deleteResponse.items[0].delete.result).to.equal(`deleted`);

                const found = await createClass(`users`).in(`odmtest`).find([`capped0`, `capped1`]);
                expect(found.map((user) => user._id)).to.deep.equal([`capped1`]);
            });

            it(`measures the payload in UTF-8 bytes`, async () => {
                //Two bytes per character in UTF-8
                const operations = userOperations(2, `ř`.repeat(200));
                const characters = operations.reduce((sum, line) => sum + JSON.stringify(line).length + 1, 0);
                const bytes = bodyBytes(operations);
                expect(bytes).to.be.above(characters);

                //Enough for the characters, not for the bytes
                setMaxBytes(Math.floor((characters + bytes) / 2));

                const { result: response, requests } = await recordBulkRequests(async () => {
                    return sendBulk(operations);
                });

                expect(requests.map((request) => request.length)).to.deep.equal([2, 2]);
                expect(response.errors).to.be.false;

                const found = await createClass(`users`).in(`odmtest`).find([`capped0`, `capped1`]);
                expect(found.length).to.equal(2);
                expect(found.every((user) => user.name === `ř`.repeat(200))).to.be.true;

                //Exactly at the boundary - a body of the maximum size fits, a byte less does not
                setMaxBytes(bytes);
                const { requests: fittingRequests } = await recordBulkRequests(async () => {
                    return sendBulk(operations);
                });
                expect(fittingRequests.map((request) => request.length)).to.deep.equal([4]);

                setMaxBytes(bytes - 1);
                const { requests: splitRequests } = await recordBulkRequests(async () => {
                    return sendBulk(operations);
                });
                expect(splitRequests.map((request) => request.length)).to.deep.equal([2, 2]);
            });

            it(`serializes every line once and never ahead of its chunk`, async () => {
                const name = `x`.repeat(200);
                //Neither all the eight documents nor four of them fit, two do
                setMaxBytes(Math.floor(2.5 * bodyBytes(userOperations(1, name))));

                const events = [];
                const serializations = [0, 0, 0, 0, 0, 0, 0, 0];
                const operations = [];
                for (let i = 0; i < 8; i++) {
                    operations.push({ index: { _index: `odmtest_users`, _id: `capped${i}` } });
                    operations.push({
                        status: `:)`,
                        name: name,
                        toJSON() {
                            serializations[i]++;
                            events.push(`serialized ${i}`);
                            return { status: this.status, name: this.name };
                        }
                    });
                }

                const { result: response, requests } = await recordBulkRequests(async () => {
                    return sendBulk(operations);
                }, () => {
                    events.push(`request`);
                });

                expect(requests.map((request) => request.length)).to.deep.equal([4, 4, 4, 4]);
                expect(serializations).to.deep.equal([1, 1, 1, 1, 1, 1, 1, 1]);

                //The scan of the whole bulk stopped at the third document proving it too large, the halved chunks reused
                //the serialized lines and every further document was serialized only when its chunk was about to be sent
                expect(events).to.deep.equal([
                    `serialized 0`, `serialized 1`, `serialized 2`, `request`,
                    `serialized 3`, `request`,
                    `serialized 4`, `serialized 5`, `request`,
                    `serialized 6`, `serialized 7`, `request`
                ]);

                expect(response.errors).to.be.false;
                expect(response.items.map((item) => item.index._id)).to.deep.equal([0, 1, 2, 3, 4, 5, 6, 7].map((i) => `capped${i}`));
            });

            it(`keeps the chunks sent before a line which can't be serialized`, async () => {
                const operations = userOperations(4, `x`.repeat(200));
                //Two documents per request
                setMaxBytes(Math.floor(2.5 * bodyBytes(operations.slice(0, 2))));
                operations[7] = { status: `:)`, name: 1n };

                const { requests } = await recordBulkRequests(async () => {
                    await expect(sendBulk(operations)).to.be.eventually.rejectedWith(esErrors.SerializationError);
                });

                //The last document is serialized only once its chunk is reached, after the first chunk was sent
                expect(requests.map((request) => request.length)).to.deep.equal([4]);
                const found = await createClass(`users`).in(`odmtest`).find([`capped0`, `capped1`, `capped2`, `capped3`]);
                expect(found.map((user) => user._id).sort()).to.deep.equal([`capped0`, `capped1`]);
            });

            it(`reports a line which can't be serialized as the client does`, async () => {
                const operations = [
                    { index: { _index: `odmtest_users`, _id: `unserializable` } },
                    { status: `:)`, name: 1n }
                ];

                const { requests } = await recordBulkRequests(async () => {
                    await expect(sendBulk(operations)).to.be.eventually.rejectedWith(esErrors.SerializationError);
                });
                expect(requests.length).to.equal(0);
            });

            it(`has a default and validates the configured value`, () => {
                //80 MiB from "config.json", safely below the 100 MiB "http.max_content_length" of ES
                expect(originalMaxSize).to.equal(80 * 1048576);

                setConfiguration({ bulk: { maxSizeMiB: `5` } });
                expect(bootstrapTest.nconf.get(`es:bulk:maxSizeB`)).to.equal(5 * 1048576);

                //Nonsense values are ignored, the maximum stays as it was
                setConfiguration({ bulk: { maxSizeMiB: 0 } });
                setConfiguration({ bulk: { maxSizeMiB: -1 } });
                setConfiguration({ bulk: { maxSizeMiB: `nonsense` } });
                setConfiguration({ bulk: { maxSizeMiB: `10abc` } });
                setConfiguration({ bulk: { maxSizeMiB: null } });
                setConfiguration({ bulk: {} });
                setConfiguration({ retries: {} });
                expect(bootstrapTest.nconf.get(`es:bulk:maxSizeB`)).to.equal(5 * 1048576);

                //A fraction of a MiB is a valid value, a tiny one never rounds down to zero
                setConfiguration({ bulk: { maxSizeMiB: 0.5 } });
                expect(bootstrapTest.nconf.get(`es:bulk:maxSizeB`)).to.equal(524288);
                setConfiguration({ bulk: { maxSizeMiB: 1e-9 } });
                expect(bootstrapTest.nconf.get(`es:bulk:maxSizeB`)).to.equal(1);
            });
        });
    });

    describe(`telemetry`, () => {
        afterEach(() => {
            //The logger is a global singleton
            setLoggerConfig();
        });

        /**
         * Runs given function with every logger record reaching the captured stdout
         * @param myFunction {function} Function to run
         * @returns {Promise<Array<Object>>} Logger records of the call
         */
        async function recordsOf(myFunction) {
            setLoggerConfig({ name: `es-odm`, streams: [{ level: `trace`, type: `console` }] });
            return bootstrapTest.captureStdout(myFunction);
        }

        it(`reports the whole record chain of a single ODM call`, async () => {
            const MyClass = createClass(`users`).in(`odmtest`);
            await new MyClass({ status: `:)`, name: `logged` }, `logged`).save();

            const records = await recordsOf(async () => {
                await MyClass.search({ query: { match_all: {} } }, 0, 10);
            });

            //The "note" comes from the "_afterSearch" step of the search engine
            const ofSearch = records.filter((record) => record.action === `search`);
            expect(ofSearch.map((record) => record.type)).to.deep.equal([
                `apiRequest`, `apiParams`, `esRequest`, `esResponse`, `note`, `apiResponse`
            ]);

            //One call, one correlation id shared by every record of it
            const logIds = new Set(ofSearch.map((record) => record.logId));
            expect(logIds.size).to.equal(1);
            expect([...logIds][0]).to.be.a(`string`);

            for (const record of ofSearch) {
                expect(record.alias).to.equal(MyClass.alias);
            }

            //The parameters of the call are logged separately from its request record
            const params = ofSearch.find((record) => record.type === `apiParams`);
            expect(params.parameters).to.deep.equal({ from: 0, size: 10 });

            //The closing record carries the summary the warning thresholds are evaluated from
            const response = ofSearch.find((record) => record.type === `apiResponse`);
            expect(response.summary.esCalls).to.equal(1);
            expect(response.summary.contentLength).to.be.above(0);
            expect(response.summary.calculatedTook).to.be.above(0);
            expect(response.totalTime).to.be.above(0);
            expect(response.items).to.equal(1);
        });

        it(`reports a failed ES call and stops the chain`, async () => {
            const MyClass = createClass(`users`).in(`odmtest`);

            const records = await recordsOf(async () => {
                await expect(MyClass.search({ query: { nonsense: {} } })).to.be.eventually.rejected;
            });

            const ofSearch = records.filter((record) => record.action === `search`);
            expect(ofSearch.map((record) => record.type)).to.deep.equal([
                `apiRequest`, `apiParams`, `esRequest`, `esError`
            ]);

            //A failed call never reaches "finish", so no closing record is written
            expect(ofSearch.some((record) => record.type === `apiResponse`)).to.be.false;
            expect(ofSearch.at(-1).msg).to.include(`Calling ES API thrown an error`);
        });

        it(`correlates the records of concurrent calls separately`, async () => {
            const MyClass = createClass(`users`).in(`odmtest`);

            const records = await recordsOf(async () => {
                await Promise.all([MyClass.count(), MyClass.count()]);
            });

            const ofCount = records.filter((record) => record.action === `count`);
            const logIds = new Set(ofCount.map((record) => record.logId));
            expect(logIds.size).to.equal(2);

            //Every call produces its own complete chain - "count" logs no parameters of its own
            for (const logId of logIds) {
                const chain = ofCount.filter((record) => record.logId === logId);
                expect(chain.map((record) => record.type)).to.deep.equal([
                    `apiRequest`, `esRequest`, `esResponse`, `apiResponse`
                ]);
            }
        });
    });

    describe(`warning thresholds`, () => {
        afterEach(() => {
            //The thresholds are stored in the global configuration
            setConfiguration({ warning: { downloadedMiB: 0, searchCalls: 0 } });
        });

        it(`warns about too many search calls`, async () => {
            const MyClass = createClass(`users`).in(`odmtest`);
            await new MyClass({ status: `:)`, name: `warned` }, `warned`).save();

            setConfiguration({ warning: { searchCalls: 1 } });

            const records = await bootstrapTest.captureStdout(async () => {
                await MyClass.search({ query: { match_all: {} } }, 0, 10);
            });

            const warnings = records.filter((record) => record.type === `warning`);
            expect(warnings.length).to.equal(1);
            expect(warnings[0].action).to.equal(`search`);
            expect(warnings[0].msg).to.equal(`Used 1 internal ES search calls to finish single ODM API request.`);
        });

        it(`doesn't warn about search calls of another action`, async () => {
            const MyClass = createClass(`users`).in(`odmtest`);
            await new MyClass({ status: `:)`, name: `unwarned` }, `unwarned`).save();

            setConfiguration({ warning: { searchCalls: 1 } });

            const records = await bootstrapTest.captureStdout(async () => {
                await MyClass.count();
            });

            expect(records.filter((record) => record.type === `warning`).length).to.equal(0);
        });

        it(`warns about too much downloaded data of a streamed response`, async () => {
            const MyClass = createClass(`documents`).in(`odmtest`);

            //Streamed responses are chunked and carry no "content-length" header - roughly 1.5 MiB of text
            const bigText = `word `.repeat(60000);
            for (let i = 0; i < 5; i++) {
                await new MyClass({ documentTitle: `big${i}`, text: bigText }, `big${i}`).save();
            }

            setConfiguration({ warning: { downloadedMiB: 1 } });

            const records = await bootstrapTest.captureStdout(async () => {
                await MyClass.search({ query: { match_all: {} } }, 0, 10);
            });

            const warnings = records.filter((record) => record.type === `warning`);
            expect(warnings.length).to.equal(1);
            expect(warnings[0].action).to.equal(`search`);
            expect(warnings[0].msg).to.match(/^Downloaded \d+\.\d\d MiB during single ODM API request\.$/);
        });

        it(`warns about too much downloaded data`, async () => {
            const originalClient = esClient.client;
            try {
                esClient.client = {
                    huge: async () => {
                        //Only the header is taken into account, the response itself may be small
                        return { body: { ok: true }, statusCode: 200, headers: { 'content-length': `${3 * 1048576}` }, meta: {} };
                    }
                };

                setConfiguration({ warning: { downloadedMiB: `2` } });

                const records = await bootstrapTest.captureStdout(async () => {
                    await callEs(`huge`);
                });

                const warnings = records.filter((record) => record.type === `warning`);
                expect(warnings.length).to.equal(1);
                expect(warnings[0].action).to.equal(`callEs`);
                expect(warnings[0].msg).to.equal(`Downloaded 3.00 MiB during single ODM API request.`);
            } finally {
                esClient.client = originalClient;
            }
        });

        it(`ignores an invalid configuration`, async () => {
            setConfiguration({ warning: { downloadedMiB: 5, searchCalls: 5 } });

            setConfiguration();
            setConfiguration({});
            setConfiguration({ warning: {} });
            setConfiguration({ warning: { downloadedMiB: `nonsense`, searchCalls: `nonsense` } });
            setConfiguration({ warning: { downloadedMiB: `10abc`, searchCalls: `10abc` } });    //parsed as 10 before
            setConfiguration({ warning: { downloadedMiB: null, searchCalls: [] } });

            expect(bootstrapTest.nconf.get(`warning:downloadedB`)).to.equal(5 * 1048576);
            expect(bootstrapTest.nconf.get(`warning:searchCalls`)).to.equal(5);

            //A fraction of a MiB is a valid value, it used to be truncated to zero and disabled the warning
            setConfiguration({ warning: { downloadedMiB: 0.5, searchCalls: `7` } });
            expect(bootstrapTest.nconf.get(`warning:downloadedB`)).to.equal(524288);
            expect(bootstrapTest.nconf.get(`warning:searchCalls`)).to.equal(7);
        });
    });
});
