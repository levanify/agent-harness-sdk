import { memoryStore } from "../src/index.ts";
import { storeContract } from "./store-contract.ts";

storeContract("the one in memory", () => ({ store: memoryStore() }));
