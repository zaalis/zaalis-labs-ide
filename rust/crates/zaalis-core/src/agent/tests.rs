use super::*;
use crate::model::ProviderId;
use crate::permission::PermissionMode;

#[test]
fn a_role_without_name_takes_it_from_its_label() {
    let role: RoleSpec = serde_json::from_value(serde_json::json!({
        "label": "Reverse Engineer", "instructions": "Analyse les fichiers."
    }))
    .expect("role with label only");
    assert_eq!(role.name, "reverse-engineer");
    assert_eq!(role.label, "Reverse Engineer");
    assert_eq!(role.instructions, "Analyse les fichiers.");

    let role: RoleSpec = serde_json::from_value(serde_json::json!("Researcher")).expect("bare role");
    assert_eq!((role.name.as_str(), role.label.as_str()), ("Researcher", "Researcher"));

    let role: RoleSpec = serde_json::from_value(serde_json::json!({})).expect("empty role");
    assert_eq!(role.name, "subagent");

    let full = RoleSpec::new("review").with_label("Relecture").mutating();
    let back: RoleSpec = serde_json::from_value(serde_json::to_value(&full).unwrap()).unwrap();
    assert_eq!(back, full);
}

fn tree_with_root() -> (AgentTree, AgentId, SessionId) {
    let session = SessionId::new();
    let mut tree = AgentTree::new();
    let root = AgentNode::new(
        session.clone(),
        RoleSpec::general_purpose(),
        ModelBinding::new(ProviderId::Mistral, Some("mistral-medium-3-5".into())),
        PermissionSet::new(PermissionMode::Semi),
        0,
    );
    let root_id = tree.insert_root(root).expect("insert root");
    (tree, root_id, session)
}

#[test]
fn a_single_agent_is_just_a_tree_of_size_one() {
    let (tree, root, _) = tree_with_root();
    assert_eq!(tree.len(), 1);
    assert_eq!(tree.roots(), std::slice::from_ref(&root));
    assert_eq!(tree.ready(), vec![root]);
}

#[test]
fn a_child_inherits_the_parent_model_and_tighter_permissions() {
    let (mut tree, root, session) = tree_with_root();
    let parent_binding = tree.get(&root).unwrap().model.clone();

    let child = AgentNode::new(
        session,
        RoleSpec::new("explore"),
        parent_binding.inherited(),
        // Asks for more than the parent has.
        PermissionSet::new(PermissionMode::Bypass),
        0,
    );
    let child_id = tree.insert_child(&root, child).expect("insert child");

    let child = tree.get(&child_id).unwrap();
    assert_eq!(child.model.provider, ProviderId::Mistral);
    assert_eq!(child.permissions.mode, PermissionMode::Semi);
    assert_eq!(child.depth, 1);
    assert_eq!(child.parent_id.as_ref(), Some(&root));
    assert_eq!(tree.get(&root).unwrap().children, vec![child_id]);
}

#[test]
fn different_agents_can_run_different_providers() {
    let session = SessionId::new();
    let mut tree = AgentTree::new();
    for (role, provider) in [
        ("architect", ProviderId::Claude),
        ("explore", ProviderId::Gemini),
        ("implement", ProviderId::Codex),
        ("review", ProviderId::Claude),
    ] {
        let node = AgentNode::new(
            session.clone(),
            RoleSpec::new(role),
            ModelBinding::new(provider, None),
            PermissionSet::new(PermissionMode::Semi),
            0,
        );
        tree.insert_root(node).expect("insert");
    }
    assert_eq!(tree.len(), 4);
    // Two agents on the same provider with different roles: the thing the
    // current provider-keyed Agents panel cannot express.
    let claude_roles: Vec<_> = tree
        .iter()
        .filter(|node| node.model.provider == ProviderId::Claude)
        .map(|node| node.role.name.as_str())
        .collect();
    assert_eq!(claude_roles, vec!["architect", "review"]);
}

#[test]
fn dependencies_gate_readiness() {
    let session = SessionId::new();
    let mut tree = AgentTree::new();
    let explore = tree
        .insert_root(AgentNode::new(
            session.clone(),
            RoleSpec::new("explore"),
            ModelBinding::new(ProviderId::Gemini, None),
            PermissionSet::read_only(),
            0,
        ))
        .unwrap();
    let implement = tree
        .insert_root(
            AgentNode::new(
                session,
                RoleSpec::new("implement").mutating(),
                ModelBinding::new(ProviderId::Mistral, None),
                PermissionSet::new(PermissionMode::Semi),
                0,
            )
            .with_dependencies([explore.clone()]),
        )
        .unwrap();

    assert_eq!(tree.ready(), vec![explore.clone()]);
    assert_eq!(tree.blockers(&implement), vec![explore.clone()]);

    tree.get_mut(&explore).unwrap().state = AgentState::Done;
    assert_eq!(tree.ready(), vec![implement.clone()]);
    assert!(tree.blockers(&implement).is_empty());
}

#[test]
fn a_failed_dependency_still_unblocks_instead_of_deadlocking() {
    let session = SessionId::new();
    let mut tree = AgentTree::new();
    let first = tree
        .insert_root(AgentNode::new(
            session.clone(),
            RoleSpec::new("a"),
            ModelBinding::new(ProviderId::Mistral, None),
            PermissionSet::read_only(),
            0,
        ))
        .unwrap();
    let second = tree
        .insert_root(
            AgentNode::new(
                session,
                RoleSpec::new("b"),
                ModelBinding::new(ProviderId::Mistral, None),
                PermissionSet::read_only(),
                0,
            )
            .with_dependencies([first.clone()]),
        )
        .unwrap();

    tree.get_mut(&first).unwrap().state = AgentState::Failed {
        error: "provider down".into(),
    };
    assert_eq!(tree.ready(), vec![second]);
}

#[test]
fn cycles_are_refused() {
    let session = SessionId::new();
    let mut tree = AgentTree::new();
    let a = tree
        .insert_root(AgentNode::new(
            session.clone(),
            RoleSpec::new("a"),
            ModelBinding::new(ProviderId::Mistral, None),
            PermissionSet::read_only(),
            0,
        ))
        .unwrap();
    let b = tree
        .insert_root(AgentNode::new(
            session,
            RoleSpec::new("b"),
            ModelBinding::new(ProviderId::Mistral, None),
            PermissionSet::read_only(),
            0,
        ))
        .unwrap();

    tree.add_dependency(&b, &a).expect("b after a");
    let err = tree
        .add_dependency(&a, &b)
        .expect_err("a after b is a cycle");
    assert!(matches!(err, TreeError::DependencyCycle(_, _)));
    assert!(matches!(
        tree.add_dependency(&a, &a),
        Err(TreeError::DependencyCycle(_, _))
    ));
}

#[test]
fn cancelling_a_parent_cancels_every_descendant() {
    let (mut tree, root, session) = tree_with_root();
    let child = tree
        .insert_child(
            &root,
            AgentNode::new(
                session.clone(),
                RoleSpec::new("explore"),
                ModelBinding::new(ProviderId::Mistral, None),
                PermissionSet::read_only(),
                0,
            ),
        )
        .unwrap();
    let grandchild = tree
        .insert_child(
            &child,
            AgentNode::new(
                session,
                RoleSpec::new("deep"),
                ModelBinding::new(ProviderId::Mistral, None),
                PermissionSet::read_only(),
                0,
            ),
        )
        .unwrap();

    let cancelled = tree.cancel_subtree(&root);
    assert_eq!(cancelled.len(), 3);
    for id in [&root, &child, &grandchild] {
        assert_eq!(tree.get(id).unwrap().state, AgentState::Cancelled);
    }
    assert!(tree.is_settled());
}

#[test]
fn depth_allowance_shrinks_with_each_generation() {
    let (mut tree, root, session) = tree_with_root();
    tree.get_mut(&root).unwrap().budget = Budget {
        max_depth: Some(1),
        ..Budget::UNLIMITED
    };
    let child = tree
        .insert_child(
            &root,
            AgentNode::new(
                session.clone(),
                RoleSpec::new("explore"),
                ModelBinding::new(ProviderId::Mistral, None),
                PermissionSet::read_only(),
                0,
            )
            .with_budget(Budget {
                max_depth: Some(0),
                ..Budget::UNLIMITED
            }),
        )
        .unwrap();

    // The child's allowance is exhausted, so it cannot spawn further.
    assert!(!tree.get(&child).unwrap().can_spawn());
    let err = tree.insert_child(
        &child,
        AgentNode::new(
            session,
            RoleSpec::new("too-deep"),
            ModelBinding::new(ProviderId::Mistral, None),
            PermissionSet::read_only(),
            0,
        ),
    );
    assert!(matches!(err, Err(TreeError::DepthExceeded(_))));
}

#[test]
fn an_explicit_child_budget_cannot_keep_the_parent_depth() {
    let (mut tree, root, session) = tree_with_root();
    tree.get_mut(&root).unwrap().budget = Budget {
        max_depth: Some(2),
        ..Budget::UNLIMITED
    };
    let node = |budget: Budget| {
        AgentNode::new(
            session.clone(),
            RoleSpec::new("recursive"),
            ModelBinding::new(ProviderId::Mistral, None),
            PermissionSet::read_only(),
            0,
        )
        .with_budget(budget)
    };
    // An empty budget object and one repeating the parent's depth used to
    // keep the full allowance at every generation.
    let child = tree.insert_child(&root, node(Budget::UNLIMITED)).unwrap();
    assert_eq!(tree.get(&child).unwrap().budget.max_depth, Some(1));
    let grandchild = tree
        .insert_child(&child, node(Budget { max_depth: Some(2), ..Budget::UNLIMITED }))
        .unwrap();
    assert_eq!(tree.get(&grandchild).unwrap().budget.max_depth, Some(0));
    assert!(!tree.get(&grandchild).unwrap().can_spawn());
    assert!(matches!(
        tree.insert_child(&grandchild, node(Budget::UNLIMITED)),
        Err(TreeError::DepthExceeded(_))
    ));
}

#[test]
fn usage_rolls_up_across_the_tree() {
    let (mut tree, root, session) = tree_with_root();
    let child = tree
        .insert_child(
            &root,
            AgentNode::new(
                session,
                RoleSpec::new("explore"),
                ModelBinding::new(ProviderId::Mistral, None),
                PermissionSet::read_only(),
                0,
            ),
        )
        .unwrap();

    tree.get_mut(&root).unwrap().usage = Usage {
        input_tokens: 100,
        output_tokens: 50,
        wall_time_ms: 900,
        ..Usage::default()
    };
    tree.get_mut(&child).unwrap().usage = Usage {
        input_tokens: 30,
        output_tokens: 20,
        wall_time_ms: 400,
        ..Usage::default()
    };

    let total = tree.total_usage();
    assert_eq!(total.total_tokens(), 200);
    // Wall time is concurrent, so it is a max rather than a sum.
    assert_eq!(total.wall_time_ms, 900);
}

#[test]
fn context_size_is_the_latest_measured_call_not_a_sum() {
    let mut usage = Usage::default();
    usage.merge(&Usage { input_tokens: 100, output_tokens: 10, context_tokens: 110, ..Usage::default() });
    usage.merge(&Usage { input_tokens: 150, output_tokens: 20, context_tokens: 170, ..Usage::default() });
    assert_eq!(usage.total_tokens(), 280);
    assert_eq!(usage.context_tokens, 170);
    // An unmeasured call keeps the last exact measurement.
    usage.merge(&Usage::default());
    assert_eq!(usage.context_tokens, 170);
}

#[test]
fn budget_limits_are_detected() {
    let budget = Budget {
        max_tokens: Some(100),
        max_rounds: Some(3),
        ..Budget::UNLIMITED
    };
    let usage = Usage {
        input_tokens: 90,
        output_tokens: 20,
        ..Usage::default()
    };
    assert_eq!(usage.exceeded(&budget), Some(BudgetLimit::Tokens));

    let usage = Usage {
        rounds: 3,
        ..Usage::default()
    };
    assert_eq!(usage.exceeded(&budget), Some(BudgetLimit::Rounds));
    assert_eq!(Usage::default().exceeded(&budget), None);
}

#[test]
fn read_only_roles_do_not_need_isolation() {
    let session = SessionId::new();
    let mut explore = AgentNode::new(
        session.clone(),
        RoleSpec::new("explore"),
        ModelBinding::new(ProviderId::Mistral, None),
        PermissionSet::read_only(),
        0,
    );
    explore.parent_id = Some(AgentId::new());
    assert!(!explore.needs_isolation());

    let mut implement = AgentNode::new(
        session,
        RoleSpec::new("implement").mutating(),
        ModelBinding::new(ProviderId::Mistral, None),
        PermissionSet::default(),
        0,
    );
    implement.parent_id = Some(AgentId::new());
    assert!(implement.needs_isolation());
}

#[test]
fn plan_mode_defaults_and_round_trips_per_node() {
    let session = SessionId::new();
    let mut node = AgentNode::new(
        session,
        RoleSpec::general_purpose(),
        ModelBinding::new(ProviderId::Mistral, None),
        PermissionSet::read_only(),
        0,
    );
    assert!(!node.plan_mode);
    assert_eq!(node.saved_permission_mode, None);

    let serialized_default = serde_json::to_value(&node).expect("serialize default");
    assert!(serialized_default.get("saved_permission_mode").is_none());

    node.plan_mode = true;
    node.saved_permission_mode = Some(PermissionMode::ReadOnly);
    let json = serde_json::to_string(&node).expect("serialize");
    let back: AgentNode = serde_json::from_str(&json).expect("deserialize");
    assert!(back.plan_mode);
    assert_eq!(back.saved_permission_mode, Some(PermissionMode::ReadOnly));
}
