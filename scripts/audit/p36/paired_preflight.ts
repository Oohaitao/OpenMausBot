/** Integration check from the real host, outside the test suite's temporary HOME. */
import assert from "node:assert/strict";
import {guardedDialog} from "./paired_dialog.ts";
import {setup} from "./site.ts";
import {calibrate} from "./prospective.ts";
import {referenceGuide} from "./paired_decision.ts";

const start=setup(1,60,true);
const controller=new AbortController();
const d=guardedDialog("no-call",start,calibrate().trade,controller.signal);
controller.abort(new Error("peer error"));
await assert.rejects(d.ask(start,"control",referenceGuide,{}),/peer error/);
assert.deepEqual(d.spent,{calls:0,tokens:0});
assert.equal(d.evidence().attempts.length,0);
console.log("No submission after peer stop. Current account, zero new calls.");
