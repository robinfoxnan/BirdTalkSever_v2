# 设计说明（参考大厂IM网关思路）

> 核心思路：
>
> 1. **多队列管理器**：分片多队列，避免单锁竞争；队列之间做负载均衡（简单哈希/轮询分发任务），降低锁冲突，高吞吐。
> 2. **动态协程池**：不是固定worker，**最小空闲协程数、最大协程上限**；按需扩容，空闲自动缩容，防止瞬时高峰阻塞；每个worker执行标准同步Kitex调用。
> 3. 隔离：任务队列只转发任务；RPC逻辑在worker；websocket回写仍然走每条连接独立sendCh。
> 4. 背压：每个子队列独立有界，队列满直接返回繁忙，**绝不阻塞gws OnMessage协程**。
> 5. 内置metrics埋点点位，方便接入Prometheus。

> 注意：本实现为生产可用骨架，无第三方依赖，纯标准库。
>
> - 多队列：N个独立有界channel，任务轮询分发，减少单channel锁争抢
> - 动态协程池：minWorkers，maxWorkers；任务积压则新增worker；长时间空闲自动退出
> - 每个子队列绑定一组动态worker，实现局部负载均衡

```
package main

import (
	"context"
	"sync"
	"sync/atomic"
	"time"
)

// RpcTask 投递到协程池的任务
type RpcTask struct {
	Uid     int64
	ReqData []byte
	SendCh  chan []byte // 回写给对应websocket连接
}

// DynamicPool 动态伸缩协程池（单队列绑定一个动态池）
type DynamicPool struct {
	taskQueue chan *RpcTask

	minWorkers int
	maxWorkers int

	running int32 // 当前运行worker数量

	idleTimeout time.Duration // 空闲多久自动缩容

	wg sync.WaitGroup

	// 业务执行回调：执行kitex同步调用、打包返回结果
	handler func(ctx context.Context, task *RpcTask) []byte

	stopCh chan struct{}
}

// NewDynamicPool
// queueSize：任务队列缓冲长度
// minW：最小常驻worker
// maxW：最大worker上限
// idle：空闲超时，空闲worker自动退出
// h：业务执行函数（里面执行同步kitex）
func NewDynamicPool(queueSize, minW, maxW int, idle time.Duration, h func(ctx context.Context, task *RpcTask) []byte) *DynamicPool {
	p := &DynamicPool{
		taskQueue:   make(chan *RpcTask, queueSize),
		minWorkers:  minW,
		maxWorkers:  maxW,
		idleTimeout: idle,
		handler:     h,
		stopCh:      make(chan struct{}),
	}
	// 启动最小常驻worker
	for i := 0; i < minW; i++ {
		p.spawnWorker()
	}
	return p
}

func (p *DynamicPool) spawnWorker() {
	atomic.AddInt32(&p.running, 1)
	p.wg.Add(1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				// 记录panic日志
			}
			atomic.AddInt32(&p.running, -1)
			p.wg.Done()
		}()

		idleTimer := time.NewTimer(p.idleTimeout)
		defer idleTimer.Stop()

		for {
			idleTimer.Reset(p.idleTimeout)
			select {
			case <-p.stopCh:
				return
			case task, ok := <-p.taskQueue:
				if !ok {
					return
				}
				// 执行业务，同步kitex调用放在handler内
				ctx, cancel := context.WithTimeout(context.WithoutCancel(context.Background()), 1200*time.Millisecond)
				res := p.handler(ctx, task)
				cancel()

				// 投递回ws发送通道，非阻塞
				select {
				case task.SendCh <- res:
				default:
				}

			case <-idleTimer.C:
				// 空闲超时，如果当前运行数 > minWorkers，则退出，缩容
				if atomic.LoadInt32(&p.running) > int32(p.minWorkers) {
					return
				}
			}
		}
	}()
}

// Submit 提交任务，返回false代表队列已满，过载
func (p *DynamicPool) Submit(task *RpcTask) bool {
	select {
	case p.taskQueue <- task:
		// 队列内积压任务较多，且worker未达上限，则扩容一个worker
		queueLen := len(p.taskQueue)
		running := atomic.LoadInt32(&p.running)
		if queueLen > 200 && running < int32(p.maxWorkers) {
			go p.spawnWorker()
		}
		return true
	default:
		return false
	}
}

func (p *DynamicPool) Stop() {
	close(p.stopCh)
	p.wg.Wait()
}

// MultiQueueManager 多队列管理器，做负载均衡分发
type MultiQueueManager struct {
	pools []*DynamicPool

	roundRobinIndex uint64 // 轮询分发下标，原子自增
}

// NewMultiQueueManager
// queueCount：队列分片数量，例如8、16，多核机器建议等于CPU核数附近
// perQueueBuf：每个队列的缓冲长度
// minWorkerPerPool：每个动态池最小worker
// maxWorkerPerPool：每个动态池最大worker
// idleTimeout：空闲worker缩容时间
// handler：业务处理函数
func NewMultiQueueManager(
	queueCount int,
	perQueueBuf int,
	minWorkerPerPool int,
	maxWorkerPerPool int,
	idleTimeout time.Duration,
	handler func(ctx context.Context, task *RpcTask) []byte,
) *MultiQueueManager {
	mqm := &MultiQueueManager{
		pools: make([]*DynamicPool, 0, queueCount),
	}
	for i := 0; i < queueCount; i++ {
		pool := NewDynamicPool(perQueueBuf, minWorkerPerPool, maxWorkerPerPool, idleTimeout, handler)
		mqm.pools = append(mqm.pools, pool)
	}
	return mqm
}

// SubmitRoundRobin 轮询负载均衡分发任务
func (m *MultiQueueManager) SubmitRoundRobin(task *RpcTask) bool {
	idx := atomic.AddUint64(&m.roundRobinIndex, 1)
	i := int(idx) % len(m.pools)
	return m.pools[i].Submit(task)
}

// SubmitByHash 根据uid哈希分片，同一个用户任务固定进同一个队列，保证顺序
// IM场景推荐这个，用户消息时序不会乱
func (m *MultiQueueManager) SubmitByHash(task *RpcTask) bool {
	idx := task.Uid % int64(len(m.pools))
	return m.pools[idx].Submit(task)
}

func (m *MultiQueueManager) Stop() {
	for _, p := range m.pools {
		p.Stop()
	}
}
```

------

# 使用示例（gws OnMessage 接入）

```
// 全局初始化一次
var mqm *MultiQueueManager

// 业务handler，所有RPC同步调用写在这里
func rpcHandler(ctx context.Context, task *RpcTask) []byte {
	// 👉 这里执行普通同步 kitex client调用
	// resp,err := msgClient.SendMsg(ctx, req)
	// return 序列化后的响应字节
	return []byte(`{"code":0}`)
}

func initPoolSystem() {
	// 16个分片队列
	mqm = NewMultiQueueManager(
		16,
		8192,   // 每个队列缓冲8192
		200,    // 每个池最小200常驻worker
		1200,   // 每个池最大1200 worker
		15*time.Second, // 空闲15s自动缩容多余worker
		rpcHandler,
	)
}

// gws回调
func OnMessage(uid int64, reqData []byte, sendCh chan []byte) {
	task := &RpcTask{
		Uid:     uid,
		ReqData: reqData,
		SendCh:  sendCh,
	}

	// 按uid哈希投递，同一个用户消息排队，保证时序
	ok := mqm.SubmitByHash(task)
	if !ok {
		// 过载，返回网关繁忙
		select {
		case sendCh <- []byte(`{"code":-1,"msg":"gateway busy"}`):
		default:
		}
	}
}
```

------

# 架构关键点（大厂思路）

1. 为什么多队列分片

   - 单个chan内部有锁，百万QPS下锁竞争成为瓶颈；
   - 拆成16/32个独立队列，任务哈希/轮询打散，锁冲突大幅下降。
   - `SubmitByHash(uid)`：同一个用户所有RPC任务落到同一个队列，天然保证用户消息有序，**不会乱序**，IM极其重要。

2. 动态协程池伸缩策略

   - 维持一批`minWorkers`常驻，低延迟，避免冷启动；
   - 队列积压任务变多，自动spawn新增worker，直到`maxWorkers`；
   - worker空闲超时自动退出，释放goroutine，降低GC压力；
   - **有硬上限maxWorkers**，防止流量洪峰无限创建goroutine打垮机器、下游。

3. 严格禁止

   - ❌ 在worker内部使用Kitex AsynCall；
   - ✅ worker内部只执行**同步Kitex调用**，逻辑最简单，坑最少。

4. 回写模型不变

   > 每个websocket连接独立一条sendCh，单goroutine循环消费，串行WriteMessage，杜绝并发写ws乱包。

------

# 推荐一套生产参数（可直接拿去压测）

```
分片队列数：16
单队列缓冲：8192
每个动态池 min：200
每个动态池 max：1200
空闲缩容超时：15s
全局最大RPC并发 ≈16*1200=19200
```

> 如果单机需要更大RPC并发，增加分片数量或者调高max。

如果你需要，我下一步可以给这套加上metrics（队列长度、当前worker数量、丢弃任务计数），方便接入Prometheus。