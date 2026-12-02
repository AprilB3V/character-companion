using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using JingjingWorldBridge;

// Exercises the production mod on the repository's game doubles. No Unity or Steam process is started.
public static class NamedLifeReaderFixture
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
    private static readonly MethodInfo Capture = typeof(SnapshotWriter).GetMethod("Capture", BindingFlags.NonPublic | BindingFlags.Instance);
    private static readonly SnapshotWriter Writer = new SnapshotWriter();

    private static Snapshot Snapshot()
    {
        return (Snapshot)Capture.Invoke(Writer, null);
    }

    private static void Write(string directory, string name, object value)
    {
        string path = Path.Combine(directory, name);
        string temp = path + ".tmp";
        File.WriteAllText(temp, Json.Serialize(value), Utf8);
        if (File.Exists(path)) File.Replace(temp, path, null);
        else File.Move(temp, path);
    }

    private static GameItem Offer(string id, string label, int price)
    {
        var store = PlayerStore.instance;
        var seller = new StoreClient { identifier = "scrapper", displayName = "拾荒者", clientIntent = StoreClient.ClientIntent.SELL };
        store.currentClientInstance = new StoreClientInstance { client = seller };
        var table = EmporiumEntry.Instance.backInvinvElement;
        table.children.Clear();
        var item = new GameItem { identifier = id, name = label, negotiated = price, owned = false };
        table.children.Add(item);
        return item;
    }

    private static TradeResult Buy(string id, string label, int price)
    {
        var item = Offer(id, label, price);
        var before = Snapshot();
        var offer = before.items.Find(row => row.id == id && row.location == "inner-counter");
        long now = CommandChannel.NowMs();
        var command = new TradeCommand { id = Guid.NewGuid().ToString("N"), action = "buy", itemId = id,
            quoteId = offer.quoteId, visitKey = before.client.visitKey, requireSingle = true, issuedAt = now };
        var result = TradeCommands.Execute(command, now);
        if (!result.ok || result.id != command.id || !item.owned || result.cashBefore - result.cashAfter != price) {
            throw new InvalidOperationException("The test transaction did not settle.");
        }
        return result;
    }

    public static int Main(string[] args)
    {
        if (args.Length != 1 || !Directory.Exists(args[0])) return 2;
        string output = Path.GetFullPath(args[0]);
        // Refuse to overwrite an existing reader. Each scenario owns a new directory.
        if (File.Exists(Path.Combine(output, "state.json"))) return 3;
        EmporiumEntry.Instance = new EmporiumEntry { invElement = new GameInventory(), backInvinvElement = new GameInventory() };
        PlayerStore.HasInstance = true;
        PlayerStore.instance = new PlayerStore { saveSlotId = 31, runID = Guid.NewGuid().ToString(), playerCash = 500, isClientArrived = true };
        NewGameData.Instance = new NewGameData();
        NegociationUIManager.Instance = new NegociationUIManager();
        ReaderJournal.enabled = true;
        var baseline = Snapshot();
        Write(output, "before.json", baseline);
        Write(output, "state.json", baseline);
        Console.WriteLine("READY");
        bool completed = false;
        Task<string> pending = Task.Run(() => Console.ReadLine());
        while (true) {
            if (pending.Wait(200)) {
                var command = pending.Result;
                if (command == null || command == "quit") return 0;
                if (command == "offer") {
                    Offer("lamp", "台灯", 120);
                    Write(output, "state.json", Snapshot());
                    Console.WriteLine("OFFERED");
                } else if (command == "cheap") {
                    var item = Offer("mug", "马克杯", 1);
                    var genuine = new ItemCondition { identifier = "genuine", display = "正品" };
                    item.itemFeatures.Add(new ItemFeature { category = "CATEGORY_AUTHENTICITY",
                        fakeCondition = genuine, realCondition = genuine });
                    Write(output, "state.json", Snapshot());
                    Console.WriteLine("CHEAP");
                } else if (command == "other") {
                    // Direct game input runs outside any bridge command scope.
                    PlayerStore.instance.currentNegociatedItem = Offer("paperclip", "纸夹", 7);
                    PlayerStore.instance.BuyItemFromTable();
                    Write(output, "state.json", Snapshot());
                    Console.WriteLine("OTHER");
                } else if (command == "trade" && !completed) {
                    var results = new List<TradeResult> { Buy("lamp", "台灯", 120), Buy("paperclip", "纸夹", 7) };
                    var after = Snapshot();
                    if (after.events.Count != 2 || after.cash != 373) return 5;
                    Write(output, "commands.json", results);
                    Write(output, "after.json", after);
                    Write(output, "state.json", after);
                    completed = true;
                    Console.WriteLine("TRADED");
                } else return 4;
                pending = Task.Run(() => Console.ReadLine());
            } else {
                CommandChannel.Poll(output);
                Write(output, "state.json", Snapshot());
            }
        }
    }
}
