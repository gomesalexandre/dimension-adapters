import { Adapter, FetchOptions, } from "../adapters/types";
import { CHAIN } from "../helpers/chains";
import { Chain } from "../adapters/types";
import { getPositionedLogArgs, PositionedLogArgs } from "../helpers/logs";


type TAddress = {
  [l: string | Chain]: string;
}

// Radiant MiddleFeeDistribution (proxy) on each chain. It collects the protocol's
// platform fees, transfers `operationExpenseRatio` of them to the operationExpenses
// treasury (protocol revenue), then forwards the remainder to MultiFeeDistribution
// for dLP lockers and emits NewTransferAdded with that remaining (post-cut) amount.
const address: TAddress = {
  [CHAIN.ARBITRUM]: '0xE10997B8d5C6e8b660451f61accF4BBA00bc901f',
  [CHAIN.BSC]: '0xcebdff400A23E5Ad1CDeB11AfdD0087d5E9dFed8',
  [CHAIN.ETHEREUM]: '0x28E395a54a64284DBA39652921Cd99924f4e3797',
  [CHAIN.BASE]: '0xC49b4D1e6CbbF4cAEf542f297449696d8B47E411'
}

// A later implementation indexed the address, so the event is read undecoded and the ratio is
// taken from the last data word, which holds it in both shapes.
const OPERATION_EXPENSES_UPDATED = 'event OperationExpensesUpdated(address operationExpenses, uint256 operationExpenseRatio)'

type LogPosition = Pick<PositionedLogArgs, 'blockNumber' | 'logIndex'>
const byPosition = (a: LogPosition, b: LogPosition) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex

// operationExpenseRatio is governance-set and has changed on every chain, so take the share in
// force at the window start plus every in-window update instead of today's value.
const getOpexShares = async (options: FetchOptions, target: string) => {
  const divisor = Number(await options.fromApi.call({ target, abi: 'uint256:RATIO_DIVISOR' }))
  const openingRatio = Number(await options.fromApi.call({ target, abi: 'uint256:operationExpenseRatio' }))
  const updates = await options.getLogs({ target, eventAbi: OPERATION_EXPENSES_UPDATED, entireLog: true, parseLog: false })
  const changes = updates.map((log: any) => ({
    blockNumber: Number(log.blockNumber),
    logIndex: Number(log.logIndex),
    ratio: Number(BigInt(`0x${log.data.slice(-64)}`)),
  }))
  // the opening value sorts before any log in the window
  return [{ blockNumber: -1, logIndex: -1, ratio: openingRatio }, ...changes.sort(byPosition)].map(({ ratio, ...position }) => {
    if (ratio >= divisor) throw new Error(`Radiant ${options.chain}: operationExpenseRatio ${ratio} leaves no locker share of RATIO_DIVISOR ${divisor}`)
    return { ...position, share: ratio / divisor }
  })
}

const fetch = async (options: FetchOptions) => {
  const target = address[options.chain]
  const transfers = await getPositionedLogArgs(options, { target, eventAbi: 'event NewTransferAdded (address indexed asset, uint256 lpUsdValue)' })
  const dailyHoldersRevenue = options.createBalances()                           // forwarded to dLP lockers
  const dailyProtocolRevenue = options.createBalances()                          // operationExpense treasury
  const opexShares = transfers.length ? await getOpexShares(options, target) : []

  for (const log of transfers) {
    const { share } = opexShares.filter((opexShare) => byPosition(opexShare, log) < 0).at(-1)!
    const lockerShare = Number(log.lpUsdValue) / 1e18
    dailyHoldersRevenue.addUSDValue(lockerShare)
    // lpUsdValue is (1 - share) of the platform fee; gross up to recover the cut taken before the event
    dailyProtocolRevenue.addUSDValue(lockerShare * share / (1 - share))
  }

  const dailyFees = options.createBalances()
  dailyFees.addBalances(dailyHoldersRevenue)
  dailyFees.addBalances(dailyProtocolRevenue)
  const dailyRevenue = dailyFees.clone(1)                                        // whole platform fee is protocol revenue

  return { dailyFees, dailyRevenue, dailyProtocolRevenue, dailyHoldersRevenue }
}

const methodology = {
  Fees: "Platform fees collected by Radiant (reserve-factor cut of borrow interest) and routed through MiddleFeeDistribution.",
  Revenue: "All platform fees are kept by the protocol (split between the operationExpenses treasury and dLP lockers).",
  ProtocolRevenue: "Share of platform fees sent to the Radiant operationExpenses treasury. Arbitrum: 0% at launch, 15% from April 2023, 20% from January 2024. BSC: 0% at launch, 20% from April 2023. Ethereum: 0% at launch, 15% from November 2023, 20% from January 2024. Base: 20% from June 2024, 0% from July to September 2024, then 20%. All chains: 40% since May 2025.",
  HoldersRevenue: "Platform fees left after the operationExpenses share, forwarded to MultiFeeDistribution and distributed to dLP lockers.",
}

const adapter: Adapter = {
  fetch, methodology,
  version: 2,
  pullHourly: true,
  adapter: {
    [CHAIN.ARBITRUM]: { start: '2023-03-18', },
    [CHAIN.BSC]: { start: '2023-03-26', },
    [CHAIN.ETHEREUM]: { start: '2023-11-01', },
    [CHAIN.BASE]: { start: '2024-06-28', },
  }
}

export default adapter;
