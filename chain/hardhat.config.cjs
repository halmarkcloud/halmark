require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");
module.exports = {
  solidity: { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "paris" } },
  networks: { localhost: { url: process.env.LOCAL_RPC || "http://127.0.0.1:8546", chainId: 31337 } },
};
