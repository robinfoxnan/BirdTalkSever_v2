# IM架构中Map选型

> 网关单机在线连接：**20万在线**，这个规模很关键，我们分开定义「网关本地内存数据」和「后端存储/缓存」，以及对应存储选型。

## 一、网关（接入层）：本地内存维护：用户→连接会话

**数据：uid → session（连接、是否登录、终端设备、心跳、掉线标记），单机上限20万在线** ✅ 选型：**泛型改造后的 concurrent-map[uint64, \*Session]**

```go
type Session struct {
    Uid uint64
    DeviceId string
    Conn net.Conn // 持有连接指针！
    IsLogin bool
    HeartbeatTs int64
}
```

理由：

1. 20万条目，数量不大，GC压力可控；
2. value是`*Session`，里面持有net.Conn，**bigcache/freecache不能存Go指针，直接排除**；
3. 大量用户上下线（读写都不少），sync.Map容易抖动，不适合；
4. 分片并发map锁粒度小，增删、心跳更新、批量遍历扇出都够用。

> 注意：网关本地只存**本机器上在线的用户**。用户下线/断连就删除这个key。**不存全量用户，只存本机瞬时在线视图。**

------

## 二、后端服务的5类数据，分开看：

 ### 2.1. 用户 → 网关映射（路由表：uid 当前在哪台网关）

   > 作用：发消息给用户时，查询用户在线，找到对应的网关节点，把消息转发过去。

- 特点：读写均衡；用户上线写、下线删；用户不在线时无记录；在线用户总量是所有网关之和。
- 存储选型：
  - 全局主存：Redis（uid -> gateway节点ID）
  - 后端本地缓存：**freecache / bigcache**（缓存热点在线路由，减少Redis查询，value是字符串，无Go指针）
  - ❌ 不要用concurrent-map存千万级全量，GC压力大。

### 2.2 用户基本信息（昵称、头像、签名等）

> 读多写极少，元数据。

- 主存储：MongoDb
- 本地缓存：freecache 

### 2.3 好友关系

   > 属于**全量静态业务数据，不是瞬时在线状态**。一个用户的好友列表，很少变更，查询多。

- 主存储：ScyllaDb（持久化）
- Redis：
- 本地缓存：freecache（缓存好友列表protobuf二进制，千万级低GC）

### 2.4 群基础信息（群名称、创建时间、群配置）

> 读多写少，静态元数据。

- 主库：MongoDB
- 本地缓存：freecache

1. 群内成员列表

   > 这个是重量级！群成员：大群几千/上万成员；群成员关系变更（进群退群）。

- 主库：ScyllaDb

- 缓存策略：小群直接缓存完整成员列表；超大群不缓存全量，按需分页从数据库读取。

  > 本地缓存：freecache。





# 三、Protobuf 对象池（减少反序列化临时对象）

> 核心背景：直接调用 `proto.Unmarshal(buf, &pbObj)` 时，如果每次都新建 `pb.UserInfo{}`，会不断在堆上创建对象，GC产生负担。 对象池的思路：**复用已经分配好的protobuf结构体，反复Reset之后重复使用，减少new的次数。**

> 适用你的场景：freecache批量Get用户资料，大量反序列化，高频创建pb对象。

## 1. 基础原理

- protobuf生成的结构体自带 `Reset()` 方法：会清空内部字段，恢复为空状态，但**不会释放已经分配的[]byte/切片底层数组**（可以复用内存）。
- sync.Pool 作为对象池：缓存闲置的pb对象；取的时候拿旧对象，用完Reset放回。

> sync.Pool特点：GC压力大的时候，池内对象会被自动清理；适合短期复用，**不能当做持久存储**，正好适合反序列化临时对象。

## 2. 完整代码示例

```go
import (
	"sync"
	"google.golang.org/protobuf/proto"
	pb "your-proto-path/userinfo"
)

// 定义对象池，存放 *pb.UserInfo
var userInfoPool = sync.Pool{
	New: func() any {
		// 池里面没有对象的时候，新建一个
		return &pb.UserInfo{}
	},
}

// 获取对象
func GetUserInfoFromPool() *pb.UserInfo {
	return userInfoPool.Get().(*pb.UserInfo)
}

// 归还对象：先Reset清空，再放回池子
func PutUserInfoToPool(u *pb.UserInfo) {
	u.Reset() // 关键！清空所有字段
	userInfoPool.Put(u)
}
```

### 使用方式（freecache Get之后反序列化）

```go
buf, err := cache.Get(uidBytes)
if err != nil {
	return nil, err
}
// 从池里拿复用对象，不是new
u := GetUserInfoFromPool()
defer PutUserInfoToPool(u) // 函数退出归还

err = proto.Unmarshal(buf, u)
if err != nil {
	return nil, err
}
// 业务读取 u.Uid, u.Nick 等字段
```

## 3. 重点细节（踩坑点）

1. **必须调用 Reset() 再放回pool** `Reset()` 清空所有字段，避免旧数据残留。

   > 坑：忘记Reset，上次的脏数据留在结构体，下次Unmarshal如果部分字段缺失，会读到旧值，产生诡异bug。

2. **不能保留池对象的引用！** 一旦调用`Put`归还对象，**绝对不要再使用这个结构体**。

```
// ❌ 错误示范：归还之后保存引用
tmp := u
PutUserInfoToPool(u)
fmt.Println(tmp.Nick) // 危险！对象已经放回池子，可能被别的goroutine拿到修改
```

业务逻辑里，**不要把从pool取出的pb对象保存到全局map/缓存**；它只是临时解析用的副本，用完立刻归还。

> 正好适配freecache场景：freecache读出的数据只是本次请求临时使用，解析完就丢弃。

1. 字符串/切片内存复用 protobuf的Reset不会释放底层已经分配的byte切片。多次Unmarshal，切片底层内存会被复用，减少堆分配，这就是池化的收益。

   > 适合短字符串的用户资料场景，收益明显。

2. sync.Pool 不是固定缓存 当系统GC触发时，sync.Pool里存放的对象会被直接清理掉。 **不要指望池里面一直保留N个对象**，只是减轻高频分配压力，不是保证对象一定存在。高并发下，New会兜底新建。

## 4. 批量查询场景优化（IM扇出批量拉取用户资料）

批量Get的时候，循环从pool拿对象，解析，读取需要字段，然后归还。

> 不要把pb对象存进你的concurrent-map或者freecache，只是临时解析使用。

### 进阶：提取需要字段，脱离pb对象

如果后续业务需要长期持有昵称、uid等，可以把需要的字段拷贝到自定义的轻量结构体，然后马上归还pb对象：

```
type LiteUser struct {
	Uid    uint64
	Nick   string
	Avatar string
}

var liteUserPool sync.Pool // 也可以给LiteUser单独做池

func parseUser(buf []byte) (*LiteUser, error) {
	pbObj := GetUserInfoFromPool()
	defer PutUserInfoToPool(pbObj)
	err := proto.Unmarshal(buf, pbObj)
	if err != nil {
		return nil, err
	}
	// 拷贝字段
	lite := &LiteUser{
		Uid: pbObj.Uid,
		Nick: pbObj.Nick,
		Avatar: pbObj.Avatar,
	}
	return lite, nil
}
```

> 这样pb对象生命周期很短，只在解析阶段存在。

## 5. 什么时候收益明显，什么时候收益小

✅ 收益高：

- 大量并发、批量反序列化（群扇出，一次性拉取几十上百个用户资料）
- 短生命周期，解析完就不再需要pb结构体

❌ 没必要：

- 单次低频查询，请求量很小，池化带来收益抵不上代码复杂度

## 6. 补充：和v2/v1 proto版本区别

现在google.golang.org/protobuf（proto v2）生成的结构体自带Reset()； 旧的gogo/protobuf同样支持Reset。

## 一句话背诵

用`sync.Pool`池化protobuf结构体；取对象从pool获取，用完调用`Reset()`清空字段再归还；池内对象用于临时反序列化解析，**禁止长期持有引用**。复用结构体以及底层切片内存，减少new对象，降低GC压力；sync.Pool内对象GC时会被清理，仅用于临时对象复用。

## 

要不要继续？

