within ;
package SchedulePackage "Test package for the schedules (docs/schedules.md)"
  constant Real k=4 "Package constant";

  type Mode = enumeration(
      on "On",
      off "Off") "Mode";

  type Length = Real(unit="m", min=0) "Length";

  type Vector = Length[3] "Vector";

  record Leaf "Leaf"
    parameter Real x=1 "x";
    parameter Real y=2 "y";
  end Leaf;

  record LeafB "Leaf with one more parameter"
    extends Leaf(x=9);
    parameter Real z=5 "z";
  end LeafB;

  record LeafS = Leaf(x=5) "Short class definition";

  record Mid "Record with a nested record"
    parameter Real x=3 "x";
    parameter Real y=x "Refers to x of this record";
    parameter Real z=0 "Enabled depending on x of this record"
      annotation(Dialog(enable=x>0));
    replaceable parameter Leaf sub "Nested record";
  end Mid;

  record MidModified "The declaration of sub has modifiers"
    replaceable parameter Leaf sub(x=7) "Without constraining clause";
    replaceable parameter Leaf con(x=7) constrainedby Leaf(y=8)
      "With a constraining clause";
    replaceable parameter Real bin=4 "With a binding";
  end MidModified;

  record Conf "Configuration"
    parameter Mode mod=Mode.on "Mode";
  end Conf;

  record ConfB "Derived configuration"
    extends Conf;
  end ConfB;

  partial record Base "Base class of the schedules"
    replaceable parameter Conf con "Configuration, not named cfg"
      annotation(Dialog(enable=false), __ctrlFlow(routing="configuration"));
    parameter Mid e "Modified in the extends clause";
    replaceable parameter Real r=1 "Redeclared as an element";
  end Base;

  record Schedule "Schedule"
    extends Base(redeclare ConfB con, e(x=30, sub(y=40)));

    redeclare parameter Length r(min=1)=6 "Redeclaration"
      annotation(Dialog(enable=con.mod==Mode.on));

    parameter Real x=100 "Same name as in the nested records";
    parameter Mid a(x=10);
    parameter Mid b(sub(y=20));
    parameter Mid c(redeclare LeafB sub);
    parameter Mid d(final x=11);
    parameter Mid g(sub.y=x) "Modifier with a dotted name, written here";
    parameter Mid h(sub=a.sub) "Nested record bound to a record";
    parameter Mid i(sub=Leaf(x=1, y=1)) "Nested record bound to a constructor";
    parameter MidModified j(redeclare LeafB sub(z=6), redeclare LeafB con,
      redeclare Length bin);
    parameter Leaf f(x(min=5));
    parameter LeafS s;
    final parameter Leaf l "All its elements are final";

    parameter Real q(min=0, unit="Pa")=1;
    final parameter Real p=1;
    constant Real o=k "Refers to a constant of the package";
    parameter Real v[2]={1,2};
    parameter Vector[:] w[2];
    parameter Real off=1 annotation(__ctrlFlow(enable=false));

    parameter Real t1 annotation(Dialog(tab="T", group="G"));
    parameter Real t2 annotation(Dialog(tab="T"));
    parameter Real t3 annotation(Dialog(group="G"));
    parameter Real t4 annotation(Dialog(tab="General"));
  end Schedule;

  package Invalid "Records which are not valid schedules"
    record NoConfiguration
      parameter Real con "Not annotated";
    end NoConfiguration;

    record SeveralConfigurations
      extends Base;
      parameter Conf con2 annotation(__ctrlFlow(routing="configuration"));
    end SeveralConfigurations;

    record ConfigurationNotRecord
      parameter Real con annotation(__ctrlFlow(routing="configuration"));
    end ConfigurationNotRecord;

    record ConfigurationDisabled
      parameter Conf con
        annotation(__ctrlFlow(enable=false, routing="configuration"));
    end ConfigurationDisabled;

    record ConfigurationRedeclared
      extends Base(redeclare ConfB con
        annotation(__ctrlFlow(routing="configuration")));
    end ConfigurationRedeclared;

    record UnknownReference
      extends Base;
      parameter Real x2=unknown;
    end UnknownReference;

    record ClassRedeclaration
      extends Base;
      parameter LocalClass loc(redeclare record R = LeafB);
    end ClassRedeclaration;

    record LocalClass
      replaceable record R = Leaf;
      parameter R rec;
    end LocalClass;
  end Invalid;

  model Template "Template"
    annotation(__ctrlFlow(
      routing="template",
      schedule={"modelica:/SchedulePackage.Schedule"}));
  end Template;

  model DeprecatedUri "Template with the deprecated form of the URI"
    annotation(__ctrlFlow(
      routing="template",
      schedule={"modelica://SchedulePackage.Schedule"}));
  end DeprecatedUri;

  model InvalidTemplate "Not marked as a template, as it stops the generation"
    annotation(__ctrlFlow(
      schedule={"modelica:/SchedulePackage.Schedule", "modelica:/SchedulePackage.None"}));
  end InvalidTemplate;

  annotation(__ctrlFlow(routing="root"));
end SchedulePackage;
